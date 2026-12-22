/** Holds up to `capacity` tokens and refills at `perSecond`. */
export class TokenBucket {

	private tokens: number;
	private updatedAtMs: number;

	constructor(
		private readonly _capacity: number,
		private readonly _perSecond: number,
		nowMs: number = Date.now(),
	) {
		this.tokens = this._capacity;
		this.updatedAtMs = nowMs;
	}

	/** Takes the tokens only when there are enough. */
	public tryTake(
		cost: number,
		nowMs: number = Date.now(),
	): boolean {
		if (this.available(nowMs) < cost) {
			return false;
		}

		this.tokens -= cost;

		return true;
	}

	/** Always takes the tokens. A negative result is the debt. */
	public take(
		cost: number,
		nowMs: number = Date.now(),
	): number {
		this.tokens = this.available(nowMs) - cost;

		return this.tokens;
	}

	public isFull(
		nowMs: number = Date.now(),
	): boolean {
		return this.available(nowMs) >= this._capacity;
	}

	private available(
		nowMs: number,
	): number {
		this.tokens = Math.min(this._capacity, this.tokens + ((Math.max(0, nowMs - this.updatedAtMs) / 1_000) * this._perSecond));
		this.updatedAtMs = nowMs;

		return this.tokens;
	}

}
