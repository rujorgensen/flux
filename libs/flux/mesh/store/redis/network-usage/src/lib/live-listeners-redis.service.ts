/**
 * The listeners of each Live Cache key and Synchronized collection, in the Mesh's Redis (FLUX-76).
 * The Mesh writes, the Portal reads.
 *
 *  networks/{networkId}/live-listeners                 hash: {role}:{name} = count, over all Processes
 *  ~/machines/processes/{processAddress}/live-listeners hash: {networkId}:{role}:{name} = count, this Process's
 *                                                      share, so a crashed Process's share can be taken off
 *
 * A key or collection name holds only `[A-Za-z0-9-]`, so the fields split on `:` without ambiguity.
 */
import type { RedisClient } from 'bun';

/** A Cache Subscriber or Cache Writer of a key, or an open handle on a collection. */
export type TLiveListenerRole = 'subscriber' | 'writer' | 'handle';

/** The listeners of a network, per Live Cache key and per collection. Maps, as a name can be `constructor`. */
export interface ILiveListeners {
	readonly cacheKeys: Map<string, { subscribers: number; writers: number; }>;
	readonly collections: Map<string, { handles: number; }>;
}

const networkKey = (networkId: string): string => `networks/${networkId}/live-listeners`;
const processKey = (processAddress: string): string => `~/machines/processes/${processAddress}/live-listeners`;

// Moves both counts as one step, and removes a field at zero. `KEYS` = network hash, Process hash;
// `ARGV` = network field, Process field, delta.
const CHANGE_SCRIPT = [
	'local n = redis.call("HINCRBY", KEYS[1], ARGV[1], ARGV[3])',
	'if n <= 0 then redis.call("HDEL", KEYS[1], ARGV[1]) end',
	'local p = redis.call("HINCRBY", KEYS[2], ARGV[2], ARGV[3])',
	'if p <= 0 then redis.call("HDEL", KEYS[2], ARGV[2]) end',
	'return n',
].join('\n');

export class LiveListenersRedisService {

	constructor(
		private readonly _client: RedisClient,
	) {}

	/** One listener more (`delta` 1) or less (-1) on this Process. */
	public async change(
		processAddress: string,
		networkId: string,
		role: TLiveListenerRole,
		name: string,
		delta: number,
	): Promise<void> {
		await this.apply(processKey(processAddress), networkId, role, name, delta);
	}

	/** Takes the share of a Process off the network counts: it crashed, or restarts with the same address. */
	public async releaseProcess(
		processAddress: string,
	): Promise<void> {
		// Moved away first, in one step: a second releaser finds nothing, and a restarted Process counts
		// into a new hash.
		const releasing: string = `${processKey(processAddress)}/releasing/${crypto.randomUUID()}`;

		try {
			await this._client.send('RENAME', [processKey(processAddress), releasing]);
		} catch {
			// No share to take off.
			return;
		}

		const entries: Record<string, string> = await this._client.hgetall(releasing);

		for (const [field, count] of Object.entries(entries)) {
			// Parsed from the end: a role and a name hold no `:`, a network id is not checked.
			const [name = '', role = '', ...networkId] = field.split(':').reverse();

			await this.apply(releasing, networkId.reverse().join(':'), role as TLiveListenerRole, name, -Number(count));
		}

		await this._client.del(releasing);
	}

	public async read(
		networkId: string,
	): Promise<ILiveListeners> {
		const entries: Record<string, string> = await this._client.hgetall(networkKey(networkId));
		const listeners: ILiveListeners = { cacheKeys: new Map(), collections: new Map() };

		for (const [field, value] of Object.entries(entries)) {
			const colon: number = field.indexOf(':');
			const role: string = field.slice(0, colon);
			const name: string = field.slice(colon + 1);
			const count: number = Number(value);

			if (role === 'handle') {
				listeners.collections.set(name, { handles: count });
			} else {
				const key: { subscribers: number; writers: number; } = listeners.cacheKeys.get(name) ?? { subscribers: 0, writers: 0 };
				key[role === 'writer' ? 'writers' : 'subscribers'] = count;
				listeners.cacheKeys.set(name, key);
			}
		}

		return listeners;
	}

	private async apply(
		processHash: string,
		networkId: string,
		role: TLiveListenerRole,
		name: string,
		delta: number,
	): Promise<void> {
		await this._client.eval(
			CHANGE_SCRIPT,
			2,
			networkKey(networkId),
			processHash,
			`${role}:${name}`,
			`${networkId}:${role}:${name}`,
			String(delta),
		);
	}

}
