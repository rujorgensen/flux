import type {
	CacheUsageRedisService,
	ICacheLimits,
} from '@flux/mesh/store/redis/network-usage';
import type { TNetworkId_S } from '@flux/shared/types';

/** The Live Cache usage of one network, as the Portal API returns it (FLUX-60). */
export interface ICacheUsageResponse {
	/** The bytes stored across the network's cache keys. */
	readonly storageBytes: number;
	/** The storage quota from the subscription; undefined when none applies. */
	readonly limits: ICacheLimits;
	/** The bytes written this UTC month; they count toward the transfer allowance. */
	readonly writtenBytes: number;
}

/** Reads the Live Cache usage of a network from the Mesh's Redis. */
export class CacheUsageService {

	constructor(
		private readonly _usage: CacheUsageRedisService,
	) {}

	public async readUsage(
		networkId: TNetworkId_S,
	): Promise<ICacheUsageResponse> {
		const [storageBytes, limits, writtenBytes] = await Promise.all([
			this._usage.readStorageBytes(networkId),
			this._usage.readLimits(networkId),
			this._usage.readWrittenBytes(networkId),
		]);

		return { storageBytes, limits, writtenBytes };
	}

}
