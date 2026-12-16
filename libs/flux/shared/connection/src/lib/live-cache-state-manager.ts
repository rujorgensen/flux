/**
 * Client side of the Live Cache protocol (ADR-0007): sends join, leave, set
 * and delete, matches the Mesh's answers, keeps the joined handles, and
 * joins them again on a new socket — the same shape as the Broadcast
 * protocol client (ADR-0006).
 */

import {
	CACHE_JOIN,
	CACHE_LEAVE,
	type TCacheKeyName,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import { FluxLiveCache } from './flux-live-cache.class';
import type { ILiveCacheContract } from './live-cache-contract';

type TSend = (message: string) => void;

interface IPendingJoin {
	readonly promise: Promise<FluxLiveCache<unknown>>;
	resolve(handle: FluxLiveCache<unknown>): void;
	reject(error: Error): void;
}

const REQUEST_TIMEOUT_MS: number = 7_000;

export class LiveCacheStateManager {

	private readonly pending: Map<TCacheKeyName, IPendingJoin> = new Map();
	private readonly joined: Map<TCacheKeyName, FluxLiveCache<unknown>> = new Map();

	/** `send` reads the current socket each time: it changes on a reconnect. */
	constructor(
		private readonly _send: () => TSend | undefined,
	) {}

	/**
	 * Joins a cache key: sends `c-join` and resolves with the handle when the
	 * current value arrives (`c-cur`). A second call gets the same handle,
	 * also while the first join is in flight.
	 */
	public join<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxLiveCache<TValue>> {
		const key: TCacheKeyName = contract.key;
		const existing: FluxLiveCache<unknown> | undefined = this.joined.get(key);

		if (existing) {
			return Promise.resolve(existing as FluxLiveCache<TValue>);
		}

		const inFlight: IPendingJoin | undefined = this.pending.get(key);

		if (inFlight) {
			return inFlight.promise as Promise<FluxLiveCache<TValue>>;
		}

		const send: TSend | undefined = this._send();

		if (!send) {
			return Promise.reject(new Error('Not connected'));
		}

		// The contract feeds every later decode of this key's payloads.
		this.contracts.set(key, contract as ILiveCacheContract<TCacheKeyName, unknown>);

		let resolve!: (handle: FluxLiveCache<unknown>) => void;
		let reject!: (error: Error) => void;
		const promise: Promise<FluxLiveCache<unknown>> = new Promise<FluxLiveCache<unknown>>((resolve_, reject_) => {
			resolve = resolve_;
			reject = reject_;
		});

		const timeout: ReturnType<typeof setTimeout> = setTimeout(
			() => this.settle(key, (request) => request.reject(new Error(`Live Cache join timed out for '${key}'`))),
			REQUEST_TIMEOUT_MS,
		);

		this.pending.set(key, {
			promise,
			resolve: (handle: FluxLiveCache<unknown>) => {
				clearTimeout(timeout);
				resolve(handle);
			},
			reject: (error: Error) => {
				clearTimeout(timeout);
				reject(error);
			},
		});

		send(`${CACHE_JOIN}:${key}`);

		return promise as Promise<FluxLiveCache<TValue>>;
	}

	/** Leaves a cache key and closes its handle. */
	public async leave(
		key: TCacheKeyName,
	): Promise<void> {
		this.joined.get(key)?.leave();
		this.joined.delete(key);
		this.contracts.delete(key);

		const send: TSend | undefined = this._send();

		if (send) {
			send(`${CACHE_LEAVE}:${key}`);
		}
	}

	/**
	 * The socket is new: the Mesh holds no subscriptions of it, so every
	 * joined key joins again. The `c-cur` answers arrive with no pending join
	 * and refresh the handles.
	 */
	public rejoin(
	): void {
		const send: TSend | undefined = this._send();

		if (!send) {
			return;
		}

		for (const key of this.joined.keys()) {
			send(`${CACHE_JOIN}:${key}`);
		}
	}

	/** The socket closed: reject the joins in flight, so a retry sends again. */
	public rejectPending(
	): void {
		for (const key of [...this.pending.keys()]) {
			this.settle(key, (request) => request.reject(new Error('Disconnected')));
		}
	}

	// ****************************************************************************
	// *** Messages from the Mesh (without the package type)
	// ****************************************************************************

	/** `{key}` or `{key}:{payload}`; no payload segment means the key is absent. */
	public onCurrent(
		message: string,
	): void {
		const { key, payload } = splitPayload(message);
		const handle: FluxLiveCache<unknown> | undefined = this.joined.get(key);

		if (handle) {
			// The answer to a rejoin: refresh the stream.
			if (payload === undefined) {
				handle.deliver(undefined);
			} else {
				this.deliverPayload(handle, key, payload);
			}

			return;
		}

		const pending: IPendingJoin | undefined = this.pending.get(key);

		if (!pending) {
			return;
		}

		const created: FluxLiveCache<unknown> = this.createHandle(key);
		this.settle(key, (request) => request.resolve(created));

		if (payload !== undefined) {
			this.deliverPayload(created, key, payload);
		} else {
			created.deliver(undefined);
		}
	}

	/** `{key}:{payload}` */
	public onUpdate(
		message: string,
	): void {
		const { key, payload } = splitPayload(message);
		const handle: FluxLiveCache<unknown> | undefined = this.joined.get(key);

		if (handle && (payload !== undefined)) {
			this.deliverPayload(handle, key, payload);
		}
	}

	/** `{key}` */
	public onGone(
		message: string,
	): void {
		const key: TCacheKeyName = message as TCacheKeyName;
		this.joined.get(key)?.deliverGone();
	}

	/** `{op}:{key}:{reason}` */
	public onError(
		message: string,
	): void {
		const [operation = '', key = '', ...rest] = message.split(':');
		const reason: string = rest.join(':');

		if (key === '*') {
			PicoLogger.error(`Live Cache request '${operation}' failed: ${reason}`, 'live-cache');

			return;
		}

		const cacheKey: TCacheKeyName = key as TCacheKeyName;

		if (operation === CACHE_JOIN) {
			this.settle(cacheKey, (request) => request.reject(new Error(reason)));

			return;
		}

		this.joined.get(cacheKey)?.deliverError(new Error(reason));
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	private createHandle(
		key: TCacheKeyName,
	): FluxLiveCache<unknown> {
		const contract = this.contracts.get(key);

		if (!contract) {
			throw new Error(`Live Cache '${key}' joined without a contract`);
		}

		const handle: FluxLiveCache<unknown> = new FluxLiveCache(
			contract,
			(message: string): void => {
				this._send()?.(message);
			},
			(): void => {
				void this.leave(key);
			},
		);

		this.joined.set(key, handle);

		return handle;
	}

	// Decodes, checks and delivers one payload. A payload the codec cannot
	// read, or a value that fails the schema, is a loud report — never a
	// silent drop — and the stream stays alive.
	private deliverPayload(
		handle: FluxLiveCache<unknown>,
		key: TCacheKeyName,
		payload: string,
	): void {
		const contract = this.contracts.get(key);

		if (!contract) {
			return;
		}

		let decoded: unknown;

		try {
			decoded = contract.decode(payload);
		} catch (error) {
			handle.deliverError(new Error(`Live Cache '${key}': the payload could not be decoded: ${error instanceof Error ? error.message : String(error)}`));

			return;
		}

		if (!contract.check(decoded)) {
			handle.deliverError(new Error(`Live Cache '${key}': the value does not match the schema of the contract: '${payload}'`));

			return;
		}

		handle.deliver(decoded);
	}

	private settle(
		key: TCacheKeyName,
		settle: (request: IPendingJoin) => void,
	): boolean {
		const request: IPendingJoin | undefined = this.pending.get(key);

		if (!request) {
			return false;
		}

		this.pending.delete(key);
		settle(request);

		return true;
	}

	// The contract of each joined key, for decoding on receive.
	private readonly contracts: Map<TCacheKeyName, ILiveCacheContract<TCacheKeyName, unknown>> = new Map();

}

/** Splits `{key}[:{payload}]`; a payload may hold colons, a key may not. */
const splitPayload = (
	message: string,
): { key: TCacheKeyName; payload: string | undefined; } => {
	const colon: number = message.indexOf(':');

	if (colon === -1) {
		return { key: message as TCacheKeyName, payload: undefined };
	}

	return {
		key: message.slice(0, colon) as TCacheKeyName,
		payload: message.slice(colon + 1),
	};
};
