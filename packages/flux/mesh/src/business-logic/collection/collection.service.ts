/**
 * Synchronized collections in the Mesh (ADR-0008): a member opens a collection,
 * gets its snapshot, and then every applied op with its sequence number.
 *
 * Rules:
 * - the Authority is asked on every open; a refusal or a thrown error answers
 *   not-authorized. Ops, reads and hash requests need an open collection on the
 *   same socket;
 * - the Mesh reads the op envelope (code, id, position) and never parses the
 *   payload;
 * - an applied op goes to every member, the writer too, so each member sees an
 *   unbroken run of sequence numbers. An op that changes nothing takes no number
 *   and is not sent;
 * - the socket subscribes before it reads the snapshot, so no op falls between
 *   the two. An op can arrive before the snapshot: the SDK drops what the
 *   snapshot already holds;
 * - the requests of one socket on one collection run one at a time.
 */
import {
	CACHE_ERROR_NOT_AUTHORIZED,
	CACHE_ERROR_QUOTA_EXCEEDED,
	CACHE_ERROR_VALUE_TOO_LARGE,
	COLLECTION_CLOSE,
	COLLECTION_ERROR,
	COLLECTION_ERROR_NOT_OPEN,
	COLLECTION_ERROR_SNAPSHOT_TOO_LARGE,
	ELEMENT_DELETE,
	COLLECTION_HASH,
	COLLECTION_OP,
	COLLECTION_OPEN,
	COLLECTION_READ,
	COLLECTION_SNAPSHOT,
	type IAppliedElementOp,
	type TCollectionErrorReason,
	type TCollectionName,
	type TNetworkId_S,
	type TSnapshotElement,
	MAX_CACHE_VALUE_BYTES,
	hashElements,
	parseElementOp,
	validateCollectionNameOrThrow,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import type { CacheUsageRedisService } from '@flux/mesh/store/redis/network-usage';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { GlobalChannelPubsub, TGlobalChannel } from '../../routing/global-channel/global-channel-pubsub.class';
import { SocketKeyQueue } from '../socket-key-queue.class';
import type { TOnLiveListener } from '../cache/cache.service';
import { type CollectionStore, type ISnapshot, appliedOpMessage } from './collection-store.class';

export type TCollectionOperation =
	typeof COLLECTION_OPEN
	| typeof COLLECTION_CLOSE
	| typeof COLLECTION_READ
	| typeof COLLECTION_HASH
	| typeof COLLECTION_OP;

/** Asks the network's Authority whether this Agent may open this collection. */
export type TAuthorizeCollection = (
	ws: TConnectedClientSocket,
	name: TCollectionName,
) => Promise<unknown>;

const collectionTopic = (
	networkId: TNetworkId_S,
	name: TCollectionName,
): TGlobalChannel => `networks/${networkId}/collection/${name}` as TGlobalChannel;

// A collection's stored bytes sit in the cache storage hash beside the cache keys. A
// cache key cannot contain `/`, so the two never collide.
const storageKeyOf = (
	name: TCollectionName,
): string => `collection/${name}`;

export class CollectionService {

	private readonly queue: SocketKeyQueue = new SocketKeyQueue();
	// The collections each socket has open.
	private readonly members: WeakMap<TConnectedClientSocket, Set<TCollectionName>> = new WeakMap();
	// Closed sockets, so an open that was waiting for the Authority does not subscribe one.
	private readonly closed: WeakSet<TConnectedClientSocket> = new WeakSet();
	// Local members per topic: the Redis subscription ends with the last.
	private readonly topicMembers: Map<TGlobalChannel, number> = new Map();

	constructor(
		private readonly _store: CollectionStore,
		private readonly _globalChannelPubsub: GlobalChannelPubsub,
		private readonly _authorize: TAuthorizeCollection,
		// The storage quota and transfer allowance, shared with the Live Cache (ADR-0008).
		private readonly _usage: CacheUsageRedisService,
		// Counts the open handles for the Portal (FLUX-76).
		private readonly _onListener: TOnLiveListener,
	) {}

	/**
	 * Handles `{op}:{name}[:{rest}]` from a client. Never rejects: a failure
	 * answers `sc-err` to the socket.
	 */
	public handle(
		ws: TConnectedClientSocket,
		operation: TCollectionOperation,
		rest: string,
	): Promise<void> {
		const colon: number = rest.indexOf(':');
		const name: string = colon === -1 ? rest : rest.slice(0, colon);

		return this.queue.run(ws, name, async (): Promise<void> => {
			try {
				await this.answer(ws, operation, name, colon === -1 ? '' : rest.slice(colon + 1));
			} catch (error) {
				PicoLogger.error(`Collection '${operation}' on '${name}' failed: ${error instanceof Error ? error.message : String(error)}`, 'collection');
				ws.send(`${COLLECTION_ERROR}:${operation}:${name}:error`);
			}
		});
	}

	/** Frees the collections of a closed socket. */
	public leaveAll(
		ws: TConnectedClientSocket,
	): void {
		this.closed.add(ws);
		// A paged snapshot that waits for a drain stops now.
		ws.data.drained?.();

		for (const name of this.members.get(ws) ?? []) {
			this.close(ws, name);
		}
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	private async answer(
		ws: TConnectedClientSocket,
		operation: TCollectionOperation,
		nameString: string,
		rest: string,
	): Promise<void> {
		try {
			validateCollectionNameOrThrow(nameString);
		} catch {
			ws.send(`${COLLECTION_ERROR}:${operation}:*:invalid-name`);

			return;
		}

		const name: TCollectionName = nameString as TCollectionName;

		if (operation === COLLECTION_OPEN) {
			await this.open(ws, name);

			return;
		}

		if (!this.members.get(ws)?.has(name)) {
			this.refuse(ws, operation, name, COLLECTION_ERROR_NOT_OPEN);

			return;
		}

		switch (operation) {
			case COLLECTION_CLOSE: {
				this.close(ws, name);

				return;
			}
			case COLLECTION_READ: {
				await this.sendSnapshot(ws, name);

				return;
			}
			case COLLECTION_HASH: {
				const snapshot: ISnapshot = await this._store.read(ws.data.networkId, name);
				ws.send(`${COLLECTION_HASH}:${name}:${snapshot.seq}:${hashElements(snapshot.elements)}`);

				return;
			}
			case COLLECTION_OP: {
				await this.applyOp(ws, name, rest);

				return;
			}
		}
	}

	private async open(
		ws: TConnectedClientSocket,
		name: TCollectionName,
	): Promise<void> {
		// A repeat open answers with the snapshot again.
		if (this.members.get(ws)?.has(name)) {
			await this.sendSnapshot(ws, name);

			return;
		}

		let authorized: unknown = false;

		try {
			authorized = await this._authorize(ws, name);
		} catch (error) {
			PicoLogger.error(`Failed to authorize the collection '${name}': ${error instanceof Error ? error.message : 'Unknown error'}`, 'collection');
		}

		if (authorized !== true) {
			this.refuse(ws, COLLECTION_OPEN, name, CACHE_ERROR_NOT_AUTHORIZED);

			return;
		}

		// The socket closed while this open waited: leaveAll() has already run.
		if (this.closed.has(ws)) {
			return;
		}

		// Member first, so a close during the awaits below releases the topic. Subscribe
		// before the snapshot read, so no op falls between the snapshot and the stream.
		const names: Set<TCollectionName> = this.members.get(ws) ?? new Set();
		names.add(name);
		this.members.set(ws, names);
		this._onListener(ws, 'handle', name, 1);

		const topic: TGlobalChannel = collectionTopic(ws.data.networkId, name);
		ws.subscribe(topic);

		const count: number = (this.topicMembers.get(topic) ?? 0) + 1;
		this.topicMembers.set(topic, count);

		try {
			if (count === 1) {
				await this._globalChannelPubsub.listen(topic);
			}

			if (!this.closed.has(ws)) {
				await this.sendSnapshot(ws, name);
			}
		} catch (error) {
			this.close(ws, name);

			throw error;
		}
	}

	private close(
		ws: TConnectedClientSocket,
		name: TCollectionName,
	): void {
		// A close of a collection this socket has not open changes nothing.
		if (!this.members.get(ws)?.delete(name)) {
			return;
		}

		this._onListener(ws, 'handle', name, -1);

		const topic: TGlobalChannel = collectionTopic(ws.data.networkId, name);
		ws.unsubscribe(topic);

		const count: number = (this.topicMembers.get(topic) ?? 1) - 1;

		if (count <= 0) {
			this.topicMembers.delete(topic);
			void this._globalChannelPubsub.unlisten(topic);
		} else {
			this.topicMembers.set(topic, count);
		}
	}

	// A snapshot serve counts toward the transfer allowance (ADR-0008), but is never
	// refused: a member must always be able to repair.
	private async sendSnapshot(
		ws: TConnectedClientSocket,
		name: TCollectionName,
	): Promise<void> {
		const snapshot: ISnapshot = await this._store.read(ws.data.networkId, name);
		const head: string = `${COLLECTION_SNAPSHOT}:${name}:${snapshot.seq}:${hashElements(snapshot.elements)}`;
		const pages: string[] = snapshotPages(snapshot.elements);
		let bytes: number = 0;

		// One read, then every page in order: the pages are one consistent snapshot. A page
		// that more pages follow starts with `+:`; the last page has the format of a one-page
		// snapshot, so an SDK from before the pages still reads a small collection.
		for (const [index, page] of pages.entries()) {
			const last: boolean = index === pages.length - 1;
			const sent: number = ws.send(`${head}:${last ? '' : '+:'}${page}`);

			// Bun answers 0 when it drops the message. The member must know.
			if (sent === 0) {
				this.refuse(ws, COLLECTION_READ, name, COLLECTION_ERROR_SNAPSHOT_TOO_LARGE);
				break;
			}

			bytes += Buffer.byteLength(page, 'utf8');

			// -1: queued behind a full buffer. Wait for the drain before the next page, so a
			// big list never fills the buffer to the drop limit. A close wakes the wait too.
			if ((sent === -1) && !last) {
				await new Promise<void>((resolve: () => void) => {
					ws.data.drained = resolve;
				});
				ws.data.drained = undefined;

				if (this.closed.has(ws)) {
					break;
				}
			}
		}

		await this._usage.increaseWrittenBytes(ws.data.networkId, bytes);
	}

	private async applyOp(
		ws: TConnectedClientSocket,
		name: TCollectionName,
		text: string,
	): Promise<void> {
		const op: Omit<IAppliedElementOp, 'seq'> | undefined = parseElementOp(text);

		if (!op) {
			ws.send(`${COLLECTION_ERROR}:${COLLECTION_OP}:${name}:invalid-op`);

			return;
		}

		const payloadBytes: number = Buffer.byteLength(op.payload, 'utf8');

		// One element may not exceed the cache value cap (ADR-0008).
		if (payloadBytes > MAX_CACHE_VALUE_BYTES) {
			this.refuse(ws, COLLECTION_OP, name, `${CACHE_ERROR_VALUE_TOO_LARGE}:${op.id}`);

			return;
		}

		const networkId: TNetworkId_S = ws.data.networkId;

		// A delete is never refused, so a network over its limits can get back under them.
		// The storage check is simple: it counts the new payload in full, ignores the bytes
		// an update frees, and ops that race can pass the quota. Move it into the apply
		// script when a network runs at its quota.
		if ((op.code !== ELEMENT_DELETE) && !(await this.withinLimits(networkId, payloadBytes))) {
			this.refuse(ws, COLLECTION_OP, name, `${CACHE_ERROR_QUOTA_EXCEEDED}:${op.id}`);

			return;
		}

		const { seq, bytes } = await this._store.apply(networkId, name, op.code, op.id, op.pos, op.payload);

		// The op changed nothing: an update or delete of an absent element.
		if (seq === 0) {
			return;
		}

		// Publish first: the shorter the time from the sequence number to the fan-out,
		// the less often members see ops out of order.
		await this._globalChannelPubsub.publish(
			collectionTopic(networkId, name),
			appliedOpMessage(name, { ...op, seq }),
		);

		await this._usage.applyWrite(networkId, storageKeyOf(name), bytes, undefined);
		await this._usage.increaseWrittenBytes(networkId, payloadBytes);
	}

	private async withinLimits(
		networkId: TNetworkId_S,
		payloadBytes: number,
	): Promise<boolean> {
		const { cacheStorageBytes } = await this._usage.readLimits(networkId);

		return (await this._usage.transferAllows(networkId, payloadBytes))
			&& ((cacheStorageBytes === undefined) || (((await this._usage.readStorageBytes(networkId)) + payloadBytes) <= cacheStorageBytes));
	}

	private refuse(
		ws: TConnectedClientSocket,
		operation: TCollectionOperation,
		name: TCollectionName,
		// A refused op appends its element id: `{reason}:{id}`.
		reason: TCollectionErrorReason | `${TCollectionErrorReason}:${string}`,
	): void {
		ws.send(`${COLLECTION_ERROR}:${operation}:${name}:${reason}`);
	}

}

/**
 * The snapshot as JSON pages of about 1 MB each, so no message passes the transfer
 * cap (FLUX-73). An element alone always fits one page; an empty snapshot is one page.
 */
export const snapshotPages = (
	elements: readonly TSnapshotElement[],
): string[] => {
	const pages: string[] = [];
	let page: string[] = [];
	let pageBytes: number = 0;

	for (const element of elements) {
		const json: string = JSON.stringify(element);
		const bytes: number = Buffer.byteLength(json, 'utf8');

		if ((page.length > 0) && (pageBytes + bytes > MAX_CACHE_VALUE_BYTES)) {
			pages.push(`[${page.join(',')}]`);
			page = [];
			pageBytes = 0;
		}

		page.push(json);
		pageBytes += bytes + 1;
	}

	pages.push(`[${page.join(',')}]`);

	return pages;
};
