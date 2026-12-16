/**
 * A Live Cache handle (ADR-0007): the typed, network-scoped key the contract
 * defined. `value` is one stream — the current value on subscribe, then every
 * change, and `undefined` when the key is deleted or absent.
 *
 * A rejected message is a report, not a death: a value that fails the
 * contract's schema fires the error callbacks with the raw payload attached,
 * and the stream stays alive — the next fitting value still arrives.
 */

import {
	type TCacheKeyName,
	CACHE_DELETE,
	CACHE_SET,
} from '@flux/shared/types';
import type { ILiveCacheContract } from './live-cache-contract';

export type TLiveCacheValueListener<TValue> = (value: TValue | undefined) => void;
export type TLiveCacheErrorListener = (error: Error) => void;

export class FluxLiveCache<TValue> {

	private readonly valueListeners: Set<TLiveCacheValueListener<TValue>> = new Set();
	private readonly errorListeners: Set<TLiveCacheErrorListener> = new Set();

	// The last delivered value, so a listener registered late gets the current
	// state at once (undefined until the join answer arrives, and again after
	// a delete).
	private delivered: { value: TValue | undefined; } | undefined;

	constructor(
		public readonly contract: ILiveCacheContract<TCacheKeyName, TValue>,
		private readonly _send: (message: string) => void,
		private readonly _onLeave: () => void,
	) {}

	/**
	 * The value stream. The callback fires with the current value at once if
	 * one was already delivered, then on every change.
	 */
	public value(
		cb: TLiveCacheValueListener<TValue>,
	): void {
		this.valueListeners.add(cb);

		if (this.delivered !== undefined) {
			cb(this.delivered.value);
		}
	}

	/**
	 * Loud failures: schema mismatches, payloads the codec cannot read, and
	 * the Mesh's refusals. Never a silent drop.
	 */
	public onError(
		cb: TLiveCacheErrorListener,
	): void {
		this.errorListeners.add(cb);
	}

	/**
	 * Writes a value. The contract's schema check runs first and throws at
	 * once on a bad shape, with the writer's own stack. The value also feeds
	 * this handle's own stream: the Mesh skips the writing socket, so the SDK
	 * is the echo.
	 */
	public set(
		value: TValue,
	): void {
		const payload: string = this.contract.encode(value);

		this._send(`${CACHE_SET}:${this.contract.key}:${payload}`);
		this.deliver(value);
	}

	/**
	 * Deletes the key. The stream answers with `undefined`.
	 */
	public delete(
	): void {
		this._send(`${CACHE_DELETE}:${this.contract.key}`);
		this.deliver(undefined);
	}

	/** Stops the subscription on the Mesh and closes the handle. */
	public leave(
	): void {
		this._onLeave();
	}

	// ****************************************************************************
	// *** Internal: the state manager feeds these
	// ****************************************************************************

	/** @internal A value arrived from the Mesh (c-cur or c-upd). */
	public deliver(
		value: TValue | undefined,
	): void {
		this.delivered = { value };

		for (const cb of this.valueListeners) {
			cb(value);
		}
	}

	/** @internal The key was deleted on the Mesh (c-gone). */
	public deliverGone(
	): void {
		this.deliver(undefined);
	}

	/** @internal A message failed: report loud, stay alive (c-err or a bad value). */
	public deliverError(
		error: Error,
	): void {
		for (const cb of this.errorListeners) {
			cb(error);
		}
	}

}
