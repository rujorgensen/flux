/**
 * Live Cache model in the Mesh (ADR-0007): every Cache Key's last value sits in
 * the cache Dragonfly, a Cache Subscriber gets the current value on join and
 * then every change, and a Cache Writer needs the Authority's approval.
 *
 * Rules:
 * - the payload is opaque: the Mesh stores and fans out the string unchanged,
 *   it never parses it;
 * - the Authority is asked when an Agent joins a key (c-join) or opens a Cache
 *   Writer (c-wr), and its approval stands for the socket's life — the
 *   Authority revokes by removing the Agent. A refused join reads nothing and
 *   subscribes nothing. A set or delete without an approved writer on the same
 *   socket is refused and never asks the Authority;
 * - a write never echoes to the writing socket, like a Channel publish: the
 *   SDK feeds the written value into its own stream;
 * - the operations of one socket on one key run one at a time, so a leave
 *   cannot overtake its join.
 */
import {
	CACHE_CURRENT,
	CACHE_DELETE,
	CACHE_ERROR,
	CACHE_ERROR_NOT_AUTHORIZED,
	CACHE_ERROR_QUOTA_EXCEEDED,
	CACHE_ERROR_VALUE_TOO_LARGE,
	CACHE_GONE,
	CACHE_JOIN,
	CACHE_LEAVE,
	CACHE_SET,
	CACHE_UPDATE,
	CACHE_WRITER_OK,
	CACHE_WRITER_OPEN,
	type TCacheKeyName,
	type TCacheOperation,
	type TNetworkId_S,
	MAX_CACHE_VALUE_BYTES,
	validateCacheKeyNameOrThrow,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { GlobalChannelPubsub, TGlobalChannel } from '../../routing/global-channel/global-channel-pubsub.class';
import type { RedisConnection } from '../../routing/redis/redis-connection.class';
import type { CacheStore } from './cache-store.class';
import type { CacheUsageRedisService, TLiveListenerRole } from '@flux/mesh/store/redis/network-usage';
import { SocketKeyQueue } from '../socket-key-queue.class';

/** The two roles the Authority approves on a Cache Key. */
export type TCacheRole = 'subscriber' | 'writer';

/** One listener more (`delta` 1) or less (-1) on a key or collection, for the Portal (FLUX-76). */
export type TOnLiveListener = (
	ws: TConnectedClientSocket,
	role: TLiveListenerRole,
	name: string,
	delta: number,
) => void;

/** Asks the network's Authority whether this Agent may take this role on this key. */
export type TAuthorizeCache = (
	ws: TConnectedClientSocket,
	role: TCacheRole,
	keyName: TCacheKeyName,
) => Promise<unknown>;

const cacheTopic = (
	networkId: TNetworkId_S,
	keyName: TCacheKeyName,
): TGlobalChannel => `networks/${networkId}/cache/${keyName}` as TGlobalChannel;

export class CacheService {

	private readonly queue: SocketKeyQueue = new SocketKeyQueue();
	// The keys each subscribed socket listens to.
	private readonly subscriptions: WeakMap<TConnectedClientSocket, Set<TCacheKeyName>> = new WeakMap();
	// The keys each socket holds an approval for, per role.
	private readonly approvals: Record<TCacheRole, WeakMap<TConnectedClientSocket, Set<TCacheKeyName>>> = {
		subscriber: new WeakMap(),
		writer: new WeakMap(),
	};
	// Closed sockets, so a join that was waiting for the Authority does not subscribe one.
	private readonly closed: WeakSet<TConnectedClientSocket> = new WeakSet();
	// Local subscribers per topic: the Redis subscription ends with the last.
	private readonly topicMembers: Map<TGlobalChannel, number> = new Map();

	constructor(
		private readonly _cacheStore: CacheStore,
		private readonly _globalChannelPubsub: GlobalChannelPubsub,
		// Publishes the network-wide cache events the Portal meters (FLUX-60).
		private readonly _redisConnection: RedisConnection,
		private readonly _authorizeCache: TAuthorizeCache,
		// Storage quota and transfer allowance, in the Mesh's Redis (FLUX-60).
		private readonly _usage: CacheUsageRedisService,
		// Counts the subscribers and writers for the Portal (FLUX-76).
		private readonly _onListener: TOnLiveListener,
	) {}

	/**
	 * Handles `{op}:{key}[:{payload}]` from a client. Answers with `c-cur` on a
	 * join, `c-wok` on an approved writer open and `c-err` on a failure; a set
	 * or delete fans out silently to the subscribers.
	 */
	public handle(
		ws: TConnectedClientSocket,
		operation: TCacheOperation,
		rest: string,
	): Promise<void> {
		// `answer` never rejects, so the queue never breaks.
		return this.queue.run(ws, rest.split(':', 1)[0] ?? '', () => this.answer(ws, operation, rest));
	}

	/**
	 * Frees the subscriptions of a closed socket.
	 */
	public leaveAll(
		ws: TConnectedClientSocket,
	): void {
		this.closed.add(ws);
		const keys: Set<TCacheKeyName> = this.subscriptions.get(ws) ?? new Set();

		for (const keyName of keys) {
			this.unsubscribe(ws, keyName);
		}

		// A writer stays approved for the socket's life: a set queued before the close still runs.
		for (const keyName of this.approvals.writer.get(ws) ?? []) {
			this._onListener(ws, 'writer', keyName, -1);
		}
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	private async answer(
		ws: TConnectedClientSocket,
		operation: TCacheOperation,
		rest: string,
	): Promise<void> {
		const firstColon: number = rest.indexOf(':');
		const keyNameString: string = firstColon === -1 ? rest : rest.slice(0, firstColon);
		const payload: string = firstColon === -1 ? '' : rest.slice(firstColon + 1);

		try {
			validateCacheKeyNameOrThrow(keyNameString);
		} catch {
			ws.send(`${CACHE_ERROR}:${operation}:*:invalid-key-name`);

			return;
		}

		const keyName: TCacheKeyName = keyNameString as TCacheKeyName;

		switch (operation) {
			case CACHE_JOIN: {
				await this.join(ws, keyName);

				return;
			}
			case CACHE_LEAVE: {
				this.leave(ws, keyName);

				return;
			}
			case CACHE_WRITER_OPEN: {
				await this.openWriter(ws, keyName);

				return;
			}
			case CACHE_SET: {
				await this.set(ws, keyName, payload);

				return;
			}
			case CACHE_DELETE: {
				await this.remove(ws, keyName);

				return;
			}
		}
	}

	private async join(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
	): Promise<void> {
		// A repeat join is idempotent: it answers with the current value again.
		if (this.subscriptions.get(ws)?.has(keyName)) {
			const currentAgain: string | null = await this._cacheStore.read(ws.data.networkId, keyName);
			ws.send(
				currentAgain === null
					? `${CACHE_CURRENT}:${keyName}`
					: `${CACHE_CURRENT}:${keyName}:${currentAgain}`,
			);

			return;
		}

		if (!(await this.approve(ws, 'subscriber', keyName))) {
			ws.send(`${CACHE_ERROR}:${CACHE_JOIN}:${keyName}:${CACHE_ERROR_NOT_AUTHORIZED}`);

			return;
		}

		// The current value first, so no update can overtake it: the store read
		// happens before the topic subscription, and the queued operations of
		// this socket on this key cannot interleave.
		const current: string | null = await this._cacheStore.read(ws.data.networkId, keyName);
		ws.send(
			current === null
				? `${CACHE_CURRENT}:${keyName}` // No payload segment: the key is absent.
				: `${CACHE_CURRENT}:${keyName}:${current}`,
		);

		// The socket closed while this join waited: leaveAll() has already run.
		if (this.closed.has(ws)) {
			return;
		}

		const topic: TGlobalChannel = cacheTopic(ws.data.networkId, keyName);
		ws.subscribe(topic);

		const members: number = (this.topicMembers.get(topic) ?? 0) + 1;
		this.topicMembers.set(topic, members);

		if (members === 1) {
			void this._globalChannelPubsub.listen(topic);
		}

		// Read after the awaits: a join of another key on this socket may have added its Set meanwhile.
		const keys: Set<TCacheKeyName> = this.subscriptions.get(ws) ?? new Set();
		keys.add(keyName);
		this.subscriptions.set(ws, keys);
		this._onListener(ws, 'subscriber', keyName, 1);
	}

	private leave(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
	): void {
		const keys: Set<TCacheKeyName> = this.subscriptions.get(ws) ?? new Set();

		if (!keys.has(keyName)) {
			return;
		}

		this.unsubscribe(ws, keyName);
	}

	// Removes one subscription and releases the topic with the last one.
	private unsubscribe(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
	): void {
		const keys: Set<TCacheKeyName> = this.subscriptions.get(ws) ?? new Set();
		keys.delete(keyName);
		this._onListener(ws, 'subscriber', keyName, -1);

		const topic: TGlobalChannel = cacheTopic(ws.data.networkId, keyName);
		ws.unsubscribe(topic);

		const members: number = (this.topicMembers.get(topic) ?? 1) - 1;

		if (members <= 0) {
			this.topicMembers.delete(topic);
			void this._globalChannelPubsub.unlisten(topic);
		} else {
			this.topicMembers.set(topic, members);
		}
	}

	private async set(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
		payload: string,
	): Promise<void> {
		// One value may not exceed 1 MB (ADR-0007).
		if (Buffer.byteLength(payload, 'utf8') > MAX_CACHE_VALUE_BYTES) {
			ws.send(`${CACHE_ERROR}:${CACHE_SET}:${keyName}:${CACHE_ERROR_VALUE_TOO_LARGE}`);

			return;
		}

		if (!this.hasWriter(ws, keyName)) {
			ws.send(`${CACHE_ERROR}:${CACHE_SET}:${keyName}:${CACHE_ERROR_NOT_AUTHORIZED}`);

			return;
		}

		const payloadBytes: number = Buffer.byteLength(payload, 'utf8');

		// The written bytes count toward the network's transfer allowance,
		// shared with Broadcast egress (ADR-0007). Checked first, so a refused
		// write changes nothing.
		if (!(await this._usage.transferAllows(ws.data.networkId, payloadBytes))) {
			ws.send(`${CACHE_ERROR}:${CACHE_SET}:${keyName}:${CACHE_ERROR_QUOTA_EXCEEDED}`);

			return;
		}

		// The storage quota: applied atomically, and a refusal changes nothing.
		const { cacheStorageBytes } = await this._usage.readLimits(ws.data.networkId);
		const total: number = await this._usage.applyWrite(ws.data.networkId, keyName, payloadBytes, cacheStorageBytes);

		if (total < 0) {
			ws.send(`${CACHE_ERROR}:${CACHE_SET}:${keyName}:${CACHE_ERROR_QUOTA_EXCEEDED}`);

			return;
		}

		await this._cacheStore.write(ws.data.networkId, keyName, payload);
		await this._usage.increaseWrittenBytes(ws.data.networkId, payloadBytes);

		await this.publishChange(
			ws,
			keyName,
			`${CACHE_UPDATE}:${keyName}:${payload}`,
			payloadBytes,
		);
	}

	private async remove(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
	): Promise<void> {
		if (!this.hasWriter(ws, keyName)) {
			ws.send(`${CACHE_ERROR}:${CACHE_DELETE}:${keyName}:${CACHE_ERROR_NOT_AUTHORIZED}`);

			return;
		}

		await this._cacheStore.remove(ws.data.networkId, keyName);
		await this._usage.removeKey(ws.data.networkId, keyName);

		await this.publishChange(
			ws,
			keyName,
			`${CACHE_GONE}:${keyName}`,
			0,
		);
	}

	// Fans the change out to every subscriber on every Process, and to the
	// Portal's network-wide metering event. The writing socket is skipped
	// locally, like a Channel publish (ADR-0001).
	private async publishChange(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
		message: string,
		payloadBytes: number,
	): Promise<void> {
		await Promise.all([
			this._globalChannelPubsub.publish(
				cacheTopic(ws.data.networkId, keyName),
				message,
				ws,
			),
			this._redisConnection
				.publishGlobal(ws.data.networkId, 'cache-change', `${message.split(':', 2).join(':')}:${payloadBytes}`)
				.catch((error: unknown): number => {
					PicoLogger.warn(`Could not publish the cache change of '${keyName}': ${String(error)}`, 'cache');

					return 0;
				}),
		]);
	}

	// Opens a Cache Writer once the Authority approves it.
	private async openWriter(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
	): Promise<void> {
		ws.send(
			(await this.approve(ws, 'writer', keyName))
				? `${CACHE_WRITER_OK}:${keyName}`
				: `${CACHE_ERROR}:${CACHE_WRITER_OPEN}:${keyName}:${CACHE_ERROR_NOT_AUTHORIZED}`,
		);
	}

	// Asks the Authority, and keeps an approval for the socket's life. An approved
	// role does not ask again; a refusal or a thrown error is not kept, so a later
	// request asks again.
	private async approve(
		ws: TConnectedClientSocket,
		role: TCacheRole,
		keyName: TCacheKeyName,
	): Promise<boolean> {
		if (this.approvals[role].get(ws)?.has(keyName)) {
			return true;
		}

		let authorized: unknown = false;

		try {
			authorized = await this._authorizeCache(ws, role, keyName);
		} catch (error) {
			PicoLogger.error(`Failed to authorize the cache ${role} of '${keyName}': ${error instanceof Error ? error.message : 'Unknown error'}`, 'cache');
		}

		if (authorized !== true) {
			return false;
		}

		// Read after the await: an approval of another key on this socket may have added its Set meanwhile.
		const approvals: Set<TCacheKeyName> = this.approvals[role].get(ws) ?? new Set();
		approvals.add(keyName);
		this.approvals[role].set(ws, approvals);

		// Not after the socket closed: leaveAll() has already taken its writers off.
		if ((role === 'writer') && !this.closed.has(ws)) {
			this._onListener(ws, 'writer', keyName, 1);
		}

		return true;
	}

	private hasWriter(
		ws: TConnectedClientSocket,
		keyName: TCacheKeyName,
	): boolean {
		return this.approvals.writer.get(ws)?.has(keyName) ?? false;
	}

}
