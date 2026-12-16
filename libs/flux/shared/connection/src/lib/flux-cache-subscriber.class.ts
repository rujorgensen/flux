/**
 * A Cache Subscriber handle (ADR-0007): reads the typed, network-scoped key
 * the contract defined. It cannot write: that is a Cache Writer, which the
 * Authority approves. `value` is one stream — the current value on
 * subscribe, then every change, and `undefined` when the key is deleted or
 * absent.
 *
 * A rejected message is a report, not a death: a value that fails the
 * contract's schema fires the error callbacks with the raw payload attached,
 * and the stream stays alive — the next fitting value still arrives.
 */

import type { TCacheKeyName } from '@flux/shared/types';
import type { ILiveCacheContract } from './live-cache-contract';

export type TLiveCacheValueListener<TValue> = (value: TValue | undefined) => void;
export type TLiveCacheErrorListener = (error: Error) => void;

export class FluxCacheSubscriber<TValue> {

	private readonly valueListeners: Set<TLiveCacheValueListener<TValue>> = new Set();
	private readonly errorListeners: Set<TLiveCacheErrorListener> = new Set();

	// The last delivered value, so a listener registered late gets the current
	// state at once (undefined until the join answer arrives, and again after
	// a delete).
	private delivered: { value: TValue | undefined; } | undefined;

	constructor(
		public readonly contract: ILiveCacheContract<TCacheKeyName, TValue>,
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

	/** Stops the subscription on the Mesh and closes the handle. */
	public leave(
	): void {
		this._onLeave();
	}

	// ****************************************************************************
	// *** Internal: the state manager feeds these
	// ****************************************************************************

	/** @internal A value arrived from the Mesh (c-cur or c-upd), or a Cache Writer of this connection wrote it. */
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
