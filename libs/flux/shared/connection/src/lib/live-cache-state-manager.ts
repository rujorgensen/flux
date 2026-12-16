/**
 * Client side of the Live Cache protocol (ADR-0007): sends join, leave,
 * writer open, set and delete, matches the Mesh's answers, keeps the open
 * handles, and opens them again on a new socket — the same shape as the
 * Broadcast protocol client (ADR-0006).
 */

import {
	CACHE_JOIN,
	CACHE_LEAVE,
	CACHE_WRITER_OPEN,
	type TCacheKeyName,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import { FluxCacheSubscriber } from './flux-cache-subscriber.class';
import { FluxCacheWriter } from './flux-cache-writer.class';
import type { ILiveCacheContract } from './live-cache-contract';

type TSend = (message: string) => void;

interface IPending<THandle> {
	readonly promise: Promise<THandle>;
	readonly contract: ILiveCacheContract<TCacheKeyName, unknown>;
	resolve(handle: THandle): void;
	reject(error: Error): void;
}

const REQUEST_TIMEOUT_MS: number = 7_000;

export class LiveCacheStateManager {

	private readonly pendingJoins: Map<TCacheKeyName, IPending<FluxCacheSubscriber<unknown>>> = new Map();
	private readonly pendingWriters: Map<TCacheKeyName, IPending<FluxCacheWriter<unknown>>> = new Map();
	private readonly joined: Map<TCacheKeyName, FluxCacheSubscriber<unknown>> = new Map();
	private readonly writers: Map<TCacheKeyName, FluxCacheWriter<unknown>> = new Map();

	/** `send` reads the current socket each time: it changes on a reconnect. */
	constructor(
		private readonly _send: () => TSend | undefined,
	) {}

	/**
	 * Opens a Cache Subscriber: sends `c-join` and resolves with the handle
	 * when the current value arrives (`c-cur`). A second call gets the same
	 * handle, also while the first join is in flight.
	 */
	public subscribe<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxCacheSubscriber<TValue>> {
		const existing: FluxCacheSubscriber<unknown> | undefined = this.joined.get(contract.key);

		if (existing) {
			return Promise.resolve(existing as FluxCacheSubscriber<TValue>);
		}

		return this.request(this.pendingJoins, CACHE_JOIN, contract as ILiveCacheContract<TCacheKeyName, unknown>) as Promise<FluxCacheSubscriber<TValue>>;
	}

	/**
	 * Opens a Cache Writer: sends `c-wr`, and resolves with the handle when
	 * the Authority approves (`c-wok`). Rejects with `not-authorized` when it
	 * refuses. A second call gets the same handle.
	 */
	public openWriter<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxCacheWriter<TValue>> {
		const existing: FluxCacheWriter<unknown> | undefined = this.writers.get(contract.key);

		if (existing) {
			return Promise.resolve(existing as FluxCacheWriter<TValue>);
		}

		return this.request(this.pendingWriters, CACHE_WRITER_OPEN, contract as ILiveCacheContract<TCacheKeyName, unknown>) as Promise<FluxCacheWriter<TValue>>;
	}

	/** Leaves a cache key and closes its Cache Subscriber. */
	public leave(
		key: TCacheKeyName,
	): void {
		if (!this.joined.delete(key)) {
			return;
		}

		this._send()?.(`${CACHE_LEAVE}:${key}`);
	}

	/**
	 * The socket is new: the Mesh holds no subscriptions or writer approvals
	 * of it, so every handle opens again. The answers arrive with no pending
	 * request: a `c-cur` refreshes a stream, a refused writer reports on its
	 * handle.
	 */
	public rejoin(
	): void {
		const send: TSend | undefined = this._send();

		if (!send) {
			return;
		}

		for (const key of this.writers.keys()) {
			send(`${CACHE_WRITER_OPEN}:${key}`);
		}

		for (const key of this.joined.keys()) {
			send(`${CACHE_JOIN}:${key}`);
		}
	}

	/** The socket closed: reject the requests in flight, so a retry sends again. */
	public rejectPending(
	): void {
		for (const pending of [this.pendingJoins, this.pendingWriters] as Map<TCacheKeyName, IPending<unknown>>[]) {
			for (const key of [...pending.keys()]) {
				settle(pending, key, (request) => request.reject(new Error('Disconnected')));
			}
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
		let handle: FluxCacheSubscriber<unknown> | undefined = this.joined.get(key);

		// No handle yet: the answer to a join in flight.
		if (!handle) {
			const pending: IPending<FluxCacheSubscriber<unknown>> | undefined = this.pendingJoins.get(key);

			if (!pending) {
				return;
			}

			const created: FluxCacheSubscriber<unknown> = new FluxCacheSubscriber(
				pending.contract,
				(): void => this.leave(key),
			);
			this.joined.set(key, created);
			settle(this.pendingJoins, key, (request) => request.resolve(created));
			handle = created;
		}

		if (payload === undefined) {
			handle.deliver(undefined);
		} else {
			deliverPayload(handle, payload);
		}
	}

	/** `{key}`: the Authority approved a writer. */
	public onWriterOk(
		message: string,
	): void {
		const key: TCacheKeyName = message as TCacheKeyName;
		const pending: IPending<FluxCacheWriter<unknown>> | undefined = this.pendingWriters.get(key);

		// A writer that opens again on a new socket has nothing to resolve.
		if (!pending) {
			return;
		}

		const created: FluxCacheWriter<unknown> = new FluxCacheWriter(
			pending.contract,
			(wire: string): void => {
				this._send()?.(wire);
			},
			(value: unknown): void => {
				this.joined.get(key)?.deliver(value);
			},
		);
		this.writers.set(key, created);
		settle(this.pendingWriters, key, (request) => request.resolve(created));
	}

	/** `{key}:{payload}` */
	public onUpdate(
		message: string,
	): void {
		const { key, payload } = splitPayload(message);
		const handle: FluxCacheSubscriber<unknown> | undefined = this.joined.get(key);

		if (handle && (payload !== undefined)) {
			deliverPayload(handle, payload);
		}
	}

	/** `{key}` */
	public onGone(
		message: string,
	): void {
		this.joined.get(message as TCacheKeyName)?.deliverGone();
	}

	/** `{op}:{key}:{reason}` */
	public onError(
		message: string,
	): void {
		const [operation = '', key = '', ...rest] = message.split(':');
		const reason: string = rest.join(':');
		const cacheKey: TCacheKeyName = key as TCacheKeyName;

		if (key === '*') {
			PicoLogger.error(`Live Cache request '${operation}' failed: ${reason}`, 'live-cache');

			return;
		}

		switch (operation) {
			case CACHE_JOIN: {
				// A refused rejoin after a reconnect: the handle gets no more values, so it is
				// dropped, and a later cacheSubscriber() sends a new join.
				if (!settle(this.pendingJoins, cacheKey, (request) => request.reject(new Error(reason)))) {
					this.joined.get(cacheKey)?.deliverError(new Error(reason));
					this.joined.delete(cacheKey);
				}

				return;
			}
			case CACHE_WRITER_OPEN: {
				// A refused reopen after a reconnect: the writer's next writes fail too.
				if (!settle(this.pendingWriters, cacheKey, (request) => request.reject(new Error(reason)))) {
					this.writers.get(cacheKey)?.deliverError(new Error(reason));
				}

				return;
			}
			default: {
				// c-set and c-del: only a writer sends them.
				this.writers.get(cacheKey)?.deliverError(new Error(reason));
			}
		}
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	// Sends `{op}:{key}` once per key and returns the promise of its answer;
	// a call while one is in flight gets the same promise.
	private request<THandle>(
		pending: Map<TCacheKeyName, IPending<THandle>>,
		operation: typeof CACHE_JOIN | typeof CACHE_WRITER_OPEN,
		contract: ILiveCacheContract<TCacheKeyName, unknown>,
	): Promise<THandle> {
		const key: TCacheKeyName = contract.key;
		const inFlight: IPending<THandle> | undefined = pending.get(key);

		if (inFlight) {
			return inFlight.promise;
		}

		const send: TSend | undefined = this._send();

		if (!send) {
			return Promise.reject(new Error('Not connected'));
		}

		let resolve!: (handle: THandle) => void;
		let reject!: (error: Error) => void;
		const promise: Promise<THandle> = new Promise<THandle>((resolve_, reject_) => {
			resolve = resolve_;
			reject = reject_;
		});
		const timeout: ReturnType<typeof setTimeout> = setTimeout(
			() => settle(pending, key, (request) => request.reject(new Error(`Live Cache '${operation}' timed out for '${key}'`))),
			REQUEST_TIMEOUT_MS,
		);

		pending.set(key, {
			promise,
			contract,
			resolve: (handle: THandle) => {
				clearTimeout(timeout);
				resolve(handle);
			},
			reject: (error: Error) => {
				clearTimeout(timeout);
				reject(error);
			},
		});

		send(`${operation}:${key}`);

		return promise;
	}

}

// Removes a pending request and settles it; false when none was in flight.
const settle = <THandle>(
	pending: Map<TCacheKeyName, IPending<THandle>>,
	key: TCacheKeyName,
	settler: (request: IPending<THandle>) => void,
): boolean => {
	const request: IPending<THandle> | undefined = pending.get(key);

	if (!request) {
		return false;
	}

	pending.delete(key);
	settler(request);

	return true;
};

// Decodes, checks and delivers one payload. A payload the codec cannot read,
// or a value that fails the schema, is a loud report — never a silent drop —
// and the stream stays alive.
const deliverPayload = (
	handle: FluxCacheSubscriber<unknown>,
	payload: string,
): void => {
	const { contract } = handle;
	let decoded: unknown;

	try {
		decoded = contract.decode(payload);
	} catch (error) {
		handle.deliverError(new Error(`Live Cache '${contract.key}': the payload could not be decoded: ${error instanceof Error ? error.message : String(error)}`));

		return;
	}

	if (!contract.check(decoded)) {
		handle.deliverError(new Error(`Live Cache '${contract.key}': the value does not match the schema of the contract: '${payload}'`));

		return;
	}

	handle.deliver(decoded);
};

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
