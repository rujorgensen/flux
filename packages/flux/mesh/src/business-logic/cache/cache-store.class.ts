/**
 * The Live Cache store (ADR-0007): the last value of every Cache Key, in the
 * cache Dragonfly. Keys are namespaced per Network, hard-isolated like a
 * Channel: `:flux:cache/{networkId}/{key}`.
 *
 * The payload is opaque: the Mesh stores the string the writer sent and hands
 * it back unchanged. It never parses it.
 */

import type { TCacheKeyName, TNetworkId_S } from '@flux/shared/types';
import type { RedisConnection } from '../../routing/redis/redis-connection.class';

const keyOf = (
	networkId: TNetworkId_S,
	keyName: TCacheKeyName,
): string => `:flux:cache/${networkId}/${keyName}`;

export class CacheStore {

	constructor(
		private readonly _redis: RedisConnection,
	) {}

	/** The stored payload, or null when the key holds no value. */
	public async read(
		networkId: TNetworkId_S,
		keyName: TCacheKeyName,
	): Promise<string | null> {
		return this._redis.hash.get(keyOf(networkId, keyName));
	}

	/** Stores the payload. No expiry: the key lives until delete (ADR-0007). */
	public async write(
		networkId: TNetworkId_S,
		keyName: TCacheKeyName,
		payload: string,
	): Promise<void> {
		await this._redis.hash.set(keyOf(networkId, keyName), payload);
	}

	/** Removes the key and its value. */
	public async remove(
		networkId: TNetworkId_S,
		keyName: TCacheKeyName,
	): Promise<void> {
		await this._redis.hash.del(keyOf(networkId, keyName));
	}

}
