/**
 * A Cache Writer handle (ADR-0007): writes and deletes the typed key the
 * contract defined. The Authority approved it when it opened; it has no
 * value stream — a writer that must read opens a Cache Subscriber too.
 *
 * The Mesh refuses a write loud, never silent: a value above the size cap or
 * the network's quota fires the error callbacks.
 */

import {
	type TCacheKeyName,
	CACHE_DELETE,
	CACHE_SET,
} from '@flux/shared/types';
import type { ILiveCacheContract } from './live-cache-contract';
import type { TLiveCacheErrorListener } from './flux-cache-subscriber.class';

export class FluxCacheWriter<TValue> {

	private readonly errorListeners: Set<TLiveCacheErrorListener> = new Set();

	constructor(
		public readonly contract: ILiveCacheContract<TCacheKeyName, TValue>,
		private readonly _send: (message: string) => void,
		// Feeds a write into a Cache Subscriber of the same key on this
		// connection: the Mesh skips the writing socket.
		private readonly _echo: (value: TValue | undefined) => void,
	) {}

	/**
	 * Writes a value. The contract's schema check runs first and throws at
	 * once on a bad shape, with the writer's own stack.
	 */
	public set(
		value: TValue,
	): void {
		const payload: string = this.contract.encode(value);

		this._send(`${CACHE_SET}:${this.contract.key}:${payload}`);
		this._echo(value);
	}

	/**
	 * Deletes the key. Every Cache Subscriber gets `undefined`.
	 */
	public delete(
	): void {
		this._send(`${CACHE_DELETE}:${this.contract.key}`);
		this._echo(undefined);
	}

	/**
	 * The Mesh's refusals of a set or delete (`value-too-large`,
	 * `quota-exceeded`, `not-authorized` after a refused reopen).
	 */
	public onError(
		cb: TLiveCacheErrorListener,
	): void {
		this.errorListeners.add(cb);
	}

	/** @internal A request of this writer failed. */
	public deliverError(
		error: Error,
	): void {
		for (const cb of this.errorListeners) {
			cb(error);
		}
	}

}
