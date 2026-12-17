/**
 * Live Cache metering in the Mesh's Redis (ADR-0007, FLUX-60). The Mesh writes
 * and reads, the Portal reads and writes the limits.
 *
 *  networks/{networkId}/cache-limits              hash cacheStorageBytes, written by the Portal from
 *                                                 the network's subscription; a missing field is no limit
 *  networks/{networkId}/cache-storage             hash: {key} = bytes and `:total` = the sum. No key or
 *                                                 `collection/{name}` holds a `:`, so none can overwrite the sum
 *  networks/{networkId}/cache-usage/{YYYY-MM}     hash writtenBytes, the bytes written this UTC month;
 *                                                 they count toward the network's transfer allowance
 */
import type { RedisClient } from 'bun';
import { broadcastLimitsKey, currentMonth, usageKey } from './broadcast-usage-redis.service';

/** Per network, from its subscription (ADR-0007). */
export interface ICacheLimits {
	/** Stored cache bytes: above it, a write is refused with quota-exceeded. */
	readonly cacheStorageBytes?: number;
}

export interface ICacheUsage {
	/** `YYYY-MM`, UTC. */
	readonly month: string;
	/** The bytes written this month, counted toward the transfer allowance. */
	readonly writtenBytes: number;
}

const cacheLimitsKey = (networkId: string): string => `networks/${networkId}/cache-limits`;
const storageKey = (networkId: string): string => `networks/${networkId}/cache-storage`;
const cacheUsageKey = (networkId: string, month: string): string => `networks/${networkId}/cache-usage/${month}`;

// Keeps the usage hashes readable for a while after their month ends.
const USAGE_TTL_S: number = 70 * 24 * 3_600;

const TOTAL_FIELD: string = ':total';
// Before FLUX-80 the sum sat in this field, where a cache key of the same name overwrote it.
const LEGACY_TOTAL_FIELD: string = 'totalBytes';

// Reads the sum into `total`. A hash from before FLUX-80 has no `:total`: sum its entries
// again, without the old sum field, and replace that field. `KEYS[1]` = storage hash.
const READ_TOTAL = [
	`local total = redis.call("HGET", KEYS[1], "${TOTAL_FIELD}")`,
	'if total then',
	'	total = tonumber(total)',
	'else',
	'	total = 0',
	'	local all = redis.call("HGETALL", KEYS[1])',
	'	for i = 1, #all, 2 do',
	`		if all[i] ~= "${LEGACY_TOTAL_FIELD}" then total = total + tonumber(all[i + 1]) end`,
	'	end',
	`	redis.call("HDEL", KEYS[1], "${LEGACY_TOTAL_FIELD}")`,
	// Kept at once: a write the limit refuses must not leave the hash without a sum.
	`	redis.call("HSET", KEYS[1], "${TOTAL_FIELD}", total)`,
	'end',
].join('\n');

// Atomic check-and-apply: the sizes of one network never race. Sets the key's
// size, moves the total, and refuses (returns -1) when the limit would be
// exceeded. `KEYS[1]` = storage hash, `ARGV` = key, newBytes, limit (or 0).
const APPLY_WRITE_SCRIPT = [
	READ_TOTAL,
	'local old = tonumber(redis.call("HGET", KEYS[1], ARGV[1]) or "0")',
	'local newBytes = tonumber(ARGV[2])',
	'local limit = tonumber(ARGV[3])',
	'local newTotal = total - old + newBytes',
	'if (limit > 0 and newTotal > limit) then',
	'	return -1',
	'end',
	`redis.call("HSET", KEYS[1], ARGV[1], newBytes, "${TOTAL_FIELD}", newTotal)`,
	'return newTotal',
].join('\n');

// Removes a key's bytes and takes them off the total, in one step. `KEYS[1]` = storage hash, `ARGV[1]` = key.
const REMOVE_SCRIPT = [
	'if redis.call("HEXISTS", KEYS[1], ARGV[1]) == 0 then return 0 end',
	READ_TOTAL,
	'local old = tonumber(redis.call("HGET", KEYS[1], ARGV[1]) or "0")',
	'redis.call("HDEL", KEYS[1], ARGV[1])',
	`redis.call("HSET", KEYS[1], "${TOTAL_FIELD}", total - old)`,
].join('\n');

export class CacheUsageRedisService {

	constructor(
		private readonly _client: RedisClient,
	) {}

	/** Replaces the limits of the network (an empty object clears them). */
	public async writeLimits(
		networkId: string,
		limits: ICacheLimits,
	): Promise<void> {
		const key: string = cacheLimitsKey(networkId);

		await this._client.del(key);

		if (limits.cacheStorageBytes !== undefined) {
			await this._client.hset(key, { cacheStorageBytes: String(limits.cacheStorageBytes) });
		}
	}

	public async readLimits(
		networkId: string,
	): Promise<ICacheLimits> {
		const value: string | null = await this._client.hget(cacheLimitsKey(networkId), 'cacheStorageBytes');
		const bytes: number = Number(value ?? Number.NaN);

		return Number.isFinite(bytes) ? { cacheStorageBytes: bytes } : {};
	}

	/**
	 * Applies one write to the storage: the key's bytes and the total, as one
	 * atomic step. Returns the new total, or -1 when the limit refuses the
	 * write (then nothing changed).
	 */
	public async applyWrite(
		networkId: string,
		keyName: string,
		bytes: number,
		limitBytes: number | undefined,
	): Promise<number> {
		const result: unknown = await this._client.eval(
			APPLY_WRITE_SCRIPT,
			1,
			storageKey(networkId),
			keyName,
			String(bytes),
			String(limitBytes ?? 0),
		);

		return Number(result);
	}

	/** Removes a key's bytes from the storage total. */
	public async removeKey(
		networkId: string,
		keyName: string,
	): Promise<void> {
		await this._client.eval(REMOVE_SCRIPT, 1, storageKey(networkId), keyName);
	}

	/** The stored bytes per cache key and collection (`collection/{name}`), for display. */
	public async readStorageEntries(
		networkId: string,
	): Promise<Record<string, number>> {
		const hash: Record<string, string> = await this._client.hgetall(storageKey(networkId));
		// The old sum field is an entry only once the hash has the new one.
		const sums: string[] = (TOTAL_FIELD in hash) ? [TOTAL_FIELD] : [LEGACY_TOTAL_FIELD];

		return Object.fromEntries(
			Object.entries(hash)
				.filter(([name]): boolean => !sums.includes(name))
				.map(([name, bytes]): [string, number] => [name, Number(bytes)]),
		);
	}

	/** The stored bytes of the network, for display. */
	public async readStorageBytes(
		networkId: string,
	): Promise<number> {
		const [total, legacyTotal] = await this._client.hmget(storageKey(networkId), [TOTAL_FIELD, LEGACY_TOTAL_FIELD]);

		return Number(total ?? legacyTotal ?? 0);
	}

	/** Counts written bytes toward the network's transfer allowance. */
	public async increaseWrittenBytes(
		networkId: string,
		bytes: number,
	): Promise<void> {
		const key: string = cacheUsageKey(networkId, currentMonth());

		await this._client.hincrby(key, 'writtenBytes', bytes);
		await this._client.expire(key, USAGE_TTL_S);
	}

	/** The bytes written this month, for the allowance check and display. */
	public async readWrittenBytes(
		networkId: string,
	): Promise<number> {
		return Number((await this._client.hget(cacheUsageKey(networkId, currentMonth()), 'writtenBytes')) ?? 0);
	}

	/** The Broadcast egress of this month, so one allowance spans both. */
	public async readBroadcastEgressBytes(
		networkId: string,
	): Promise<number> {
		return Number((await this._client.hget(usageKey(networkId, currentMonth()), 'egressBytes')) ?? 0);
	}

	/**
	 * Whether `bytes` more fit in this month's transfer allowance, which Broadcast
	 * egress and written bytes share (ADR-0007). True when the network has no limit.
	 */
	public async transferAllows(
		networkId: string,
		bytes: number,
	): Promise<boolean> {
		const limit: number | undefined = await this.readTransferBytesPerMonth(networkId);

		if (limit === undefined) {
			return true;
		}

		const used: number = (await this.readBroadcastEgressBytes(networkId)) + (await this.readWrittenBytes(networkId));

		return (used + bytes) <= limit;
	}

	/** The network's transfer allowance for this month, shared with Broadcast egress. */
	public async readTransferBytesPerMonth(
		networkId: string,
	): Promise<number | undefined> {
		const [value] = await this._client.hmget(broadcastLimitsKey(networkId), ['transferBytesPerMonth']);
		const limit: number = Number(value ?? Number.NaN);

		return Number.isFinite(limit) ? limit : undefined;
	}

}
