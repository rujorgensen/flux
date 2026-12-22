import { PicoLogger } from '@utils/pico-logger';
import { TokenBucket } from './token-bucket.class';

export interface IMeshLimits {
	/** Sign-ons per client IP. */
	readonly signOnBurst: number;
	readonly signOnsPerSecond: number;
	/** Agent sign-ons of one network that wait for its Authority at the same time. */
	readonly pendingSignOnsPerNetwork: number;
	readonly socketsPerIp: number;
	readonly socketsPerNetwork: number;
	/** Message units per Agent socket: one message costs 1, plus 1 per 16 KiB. */
	readonly messageBurst: number;
	readonly messagesPerSecond: number;
	/** An Authority answers for all Agents of its network, so it gets this many times more. */
	readonly authorityMessageFactor: number;
}

export type TMessageVerdict = 'ok' | 'warn' | 'close';

export interface IMessageBudget {
	readonly bucket: TokenBucket;
	readonly capacity: number;
	isWarned: boolean;
}

// Many clients can share one IP (an office, one server with many apps), so the limits per IP are wide.
export const DEFAULT_MESH_LIMITS: IMeshLimits = {
	signOnBurst: 200,
	signOnsPerSecond: 10,
	pendingSignOnsPerNetwork: 200,
	socketsPerIp: 1_000,
	socketsPerNetwork: 10_000,
	messageBurst: 2_000,
	messagesPerSecond: 500,
	authorityMessageFactor: 10,
};

const BYTES_PER_UNIT: number = 16 * 1024;

/**
 * The limits that protect one Mesh Process from abuse. With `isLogOnly` nothing
 * is refused: the log shows what would be, so an operator can check real traffic first.
 */
// ponytail: counts per Process, not in Redis. With N Processes a client gets N times the limit.
export class MeshLimits {

	private readonly signOns: Map<string, TokenBucket> = new Map();
	private readonly pendingSignOns: Map<string, number> = new Map();
	private readonly socketsByIp: Map<string, number> = new Map();
	private readonly socketsByNetwork: Map<string, number> = new Map();
	private readonly loggedAtMs: Map<string, number> = new Map();

	constructor(
		private readonly _limits: IMeshLimits,
		private readonly _isLogOnly: boolean,
	) {}

	public allowSignOn(
		clientKey: string | undefined,
	): boolean {
		if (clientKey === undefined) {
			return true;
		}

		let bucket: TokenBucket | undefined = this.signOns.get(clientKey);
		if (!bucket) {
			bucket = new TokenBucket(this._limits.signOnBurst, this._limits.signOnsPerSecond);
			this.signOns.set(clientKey, bucket);
		}

		return bucket.tryTake(1) || this.refuse('sign-ons per IP', clientKey);
	}

	/** Runs `signOn`, or returns `undefined` when too many of the network's sign-ons already wait. */
	public async withPendingSignOn<T>(
		networkId: string,
		signOn: () => Promise<T>,
	): Promise<T | undefined> {
		if (((this.pendingSignOns.get(networkId) ?? 0) >= this._limits.pendingSignOnsPerNetwork) && !this.refuse('waiting sign-ons per network', networkId)) {
			return undefined;
		}

		this.add(this.pendingSignOns, networkId, 1);
		try {
			return await signOn();
		} finally {
			this.add(this.pendingSignOns, networkId, -1);
		}
	}

	public allowSocket(
		clientKey: string | undefined,
		networkId: string,
	): boolean {
		if ((clientKey !== undefined) && ((this.socketsByIp.get(clientKey) ?? 0) >= this._limits.socketsPerIp) && !this.refuse('sockets per IP', clientKey)) {
			return false;
		}

		return ((this.socketsByNetwork.get(networkId) ?? 0) < this._limits.socketsPerNetwork) || this.refuse('sockets per network', networkId);
	}

	public socketOpened(
		clientKey: string | undefined,
		networkId: string,
	): void {
		this.countSocket(clientKey, networkId, 1);
	}

	public socketClosed(
		clientKey: string | undefined,
		networkId: string,
	): void {
		this.countSocket(clientKey, networkId, -1);
	}

	public createMessageBudget(
		isAuthority: boolean,
	): IMessageBudget {
		const factor: number = isAuthority ? this._limits.authorityMessageFactor : 1;
		const capacity: number = this._limits.messageBurst * factor;

		return { bucket: new TokenBucket(capacity, this._limits.messagesPerSecond * factor), capacity, isWarned: false };
	}

	/** Warns once when the budget is empty, and closes the socket when it is one full burst in debt. */
	public chargeMessage(
		budget: IMessageBudget,
		bytes: number,
		socketName: string,
	): TMessageVerdict {
		const left: number = budget.bucket.take(1 + Math.floor(bytes / BYTES_PER_UNIT));

		if (left >= 0) {
			budget.isWarned = budget.isWarned && (left < (budget.capacity / 2));

			return 'ok';
		}

		if ((left < -budget.capacity) && !this.refuse('messages per socket', socketName)) {
			return 'close';
		}

		if (budget.isWarned) {
			return 'ok';
		}

		budget.isWarned = true;

		return this.refuse('messages per socket (warning)', socketName) ? 'ok' : 'warn';
	}

	/** Forgets clients that are back at their full budget, so the maps stay small. */
	public sweep(
		nowMs: number = Date.now(),
	): void {
		for (const [key, bucket] of this.signOns) {
			if (bucket.isFull(nowMs)) {
				this.signOns.delete(key);
			}
		}

		for (const [key, loggedAtMs] of this.loggedAtMs) {
			if ((nowMs - loggedAtMs) > 60_000) {
				this.loggedAtMs.delete(key);
			}
		}
	}

	/** Logs at most once a minute per limit and client. Returns true when the client passes anyway. */
	private refuse(
		limit: string,
		key: string,
	): boolean {
		const nowMs: number = Date.now();
		const logKey: string = `${limit} ${key}`;

		if ((nowMs - (this.loggedAtMs.get(logKey) ?? 0)) > 60_000) {
			this.loggedAtMs.set(logKey, nowMs);
			PicoLogger.warn(`Limit reached${this._isLogOnly ? ' (log only)' : ''}: ${limit}, ${key}`, 'limits');
		}

		return this._isLogOnly;
	}

	private countSocket(
		clientKey: string | undefined,
		networkId: string,
		change: 1 | -1,
	): void {
		if (clientKey !== undefined) {
			this.add(this.socketsByIp, clientKey, change);
		}
		this.add(this.socketsByNetwork, networkId, change);
	}

	private add(
		counts: Map<string, number>,
		key: string,
		change: 1 | -1,
	): void {
		const count: number = (counts.get(key) ?? 0) + change;

		if (count > 0) {
			counts.set(key, count);
		} else {
			counts.delete(key);
		}
	}

}
