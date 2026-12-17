import {
	type CacheUsageRedisService,
	type ILiveListeners,
	type LiveListenersRedisService,
	currentMonth,
} from '@flux/mesh/store/redis/network-usage';
import type { TNetworkId_S } from '@flux/shared/types';

/** One stored Live Cache key or Synchronized collection, and its bytes. */
export interface IStoredEntry {
	readonly name: string;
	readonly bytes: number;
}

/** A Live Cache key: its bytes (0 before the first write), and its listeners now (FLUX-76). */
export interface ICacheKeyEntry extends IStoredEntry {
	readonly subscribers: number;
	readonly writers: number;
}

/** A Synchronized collection: its snapshot bytes, and its open handles now (FLUX-76). */
export interface ICollectionEntry extends IStoredEntry {
	readonly handles: number;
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
		readonly cacheKeys: ICacheKeyEntry[];
		/** Largest first. */
		readonly collections: ICollectionEntry[];
	};
}

// The Mesh meters a collection under this prefix; a cache key name cannot hold a `/`.
const COLLECTION_PREFIX: string = 'collection/';

/** Reads the usage of a network from the Mesh's Redis. */
export class UsageService {

	constructor(
		private readonly _usage: CacheUsageRedisService,
		private readonly _listeners: LiveListenersRedisService,
	) {}

	public async readUsage(
		networkId: TNetworkId_S,
	): Promise<IUsageResponse> {
		const [broadcastBytes, cacheBytes, transferLimit, usedBytes, limits, entries, listeners] = await Promise.all([
			this._usage.readBroadcastEgressBytes(networkId),
			this._usage.readWrittenBytes(networkId),
			this._usage.readTransferBytesPerMonth(networkId),
			this._usage.readStorageBytes(networkId),
			this._usage.readLimits(networkId),
			this._usage.readStorageEntries(networkId),
			this._listeners.read(networkId),
		]);

		const byBytes = (a: IStoredEntry, b: IStoredEntry): number => b.bytes - a.bytes;
		// Maps, as a name can be `constructor`.
		const keyBytes: Map<string, number> = new Map();
		const collectionBytes: Map<string, number> = new Map();

		for (const [name, bytes] of Object.entries(entries)) {
			if (name.startsWith(COLLECTION_PREFIX)) {
				collectionBytes.set(name.slice(COLLECTION_PREFIX.length), bytes);
			} else {
				keyBytes.set(name, bytes);
			}
		}

		const { cacheKeys, collections }: ILiveListeners = listeners;

		return {
			month: currentMonth(),
			transfer: { broadcastBytes, cacheBytes, limitBytes: transferLimit },
			storage: {
				usedBytes,
				limitBytes: limits.cacheStorageBytes,
				// A name with listeners but no stored value shows too.
				cacheKeys: [...new Set([...keyBytes.keys(), ...cacheKeys.keys()])]
					.map((name: string): ICacheKeyEntry => ({ name, bytes: keyBytes.get(name) ?? 0, subscribers: cacheKeys.get(name)?.subscribers ?? 0, writers: cacheKeys.get(name)?.writers ?? 0 }))
					.sort(byBytes),
				collections: [...new Set([...collectionBytes.keys(), ...collections.keys()])]
					.map((name: string): ICollectionEntry => ({ name, bytes: collectionBytes.get(name) ?? 0, handles: collections.get(name)?.handles ?? 0 }))
					.sort(byBytes),
			},
		};
	}

}
