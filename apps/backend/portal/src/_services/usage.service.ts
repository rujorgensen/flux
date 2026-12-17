import {
	type CacheUsageRedisService,
	currentMonth,
} from '@flux/mesh/store/redis/network-usage';
import type { TNetworkId_S } from '@flux/shared/types';

/** One stored Live Cache key or Synchronized collection, and its bytes. */
export interface IStoredEntry {
	readonly name: string;
	readonly bytes: number;
}

/** The usage of one network this month, as the Portal API returns it (FLUX-64, FLUX-71). */
export interface IUsageResponse {
	/** `YYYY-MM`, UTC: the month the transfer counts toward. */
	readonly month: string;
	/** One allowance for Broadcast egress and Live Cache and collection traffic (ADR-0007, ADR-0008). */
	readonly transfer: {
		readonly broadcastBytes: number;
		readonly cacheBytes: number;
		/** Undefined when the network has no limit. */
		readonly limitBytes?: number;
	};
	/** Live Cache keys and collection snapshots share one storage quota. */
	readonly storage: {
		readonly usedBytes: number;
		/** Undefined when the network has no limit. */
		readonly limitBytes?: number;
		/** Largest first. */
		readonly cacheKeys: IStoredEntry[];
		/** Largest first. */
		readonly collections: IStoredEntry[];
	};
}

// The Mesh meters a collection under this prefix; a cache key name cannot hold a `/`.
const COLLECTION_PREFIX: string = 'collection/';

/** Reads the usage of a network from the Mesh's Redis. */
export class UsageService {

	constructor(
		private readonly _usage: CacheUsageRedisService,
	) {}

	public async readUsage(
		networkId: TNetworkId_S,
	): Promise<IUsageResponse> {
		const [broadcastBytes, cacheBytes, transferLimit, usedBytes, limits, entries] = await Promise.all([
			this._usage.readBroadcastEgressBytes(networkId),
			this._usage.readWrittenBytes(networkId),
			this._usage.readTransferBytesPerMonth(networkId),
			this._usage.readStorageBytes(networkId),
			this._usage.readLimits(networkId),
			this._usage.readStorageEntries(networkId),
		]);

		const byBytes = (a: IStoredEntry, b: IStoredEntry): number => b.bytes - a.bytes;
		const all: [string, number][] = Object.entries(entries);

		return {
			month: currentMonth(),
			transfer: { broadcastBytes, cacheBytes, limitBytes: transferLimit },
			storage: {
				usedBytes,
				limitBytes: limits.cacheStorageBytes,
				cacheKeys: all
					.filter(([name]) => !name.startsWith(COLLECTION_PREFIX))
					.map(([name, bytes]): IStoredEntry => ({ name, bytes }))
					.sort(byBytes),
				collections: all
					.filter(([name]) => name.startsWith(COLLECTION_PREFIX))
					.map(([name, bytes]): IStoredEntry => ({ name: name.slice(COLLECTION_PREFIX.length), bytes }))
					.sort(byBytes),
			},
		};
	}

}
