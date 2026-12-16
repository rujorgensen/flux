import type { ESubscriptionType } from '@prisma-types/flux';
import type {
	CacheUsageRedisService,
	ICacheLimits,
} from '@flux/mesh/store/redis/network-usage';
import type { NetworkRepository } from '../repository/network.repository';

const GB: number = 1_000_000_000;

/**
 * Live Cache storage quota per subscription (ADR-0007, FLUX-60). First
 * values, to be tuned: there are no external users yet. Written bytes also
 * count toward the network's transfer allowance, which the Mesh enforces.
 */
const CACHE_LIMITS: Readonly<Record<ESubscriptionType, ICacheLimits>> = {
	FREE: { cacheStorageBytes: 1 * GB },
	MEDIUM: { cacheStorageBytes: 10 * GB },
	HIGH: { cacheStorageBytes: 100 * GB },
};

/**
 * Writes each network's cache storage quota to the Mesh's Redis, where the
 * Mesh refuses a write above it with quota-exceeded.
 *
 * A self-hosted instance has no plan: its sync clears the limits, so the
 * Mesh enforces none.
 */
export class CacheLimitsService {

	constructor(
		private readonly _networkRepository: NetworkRepository,
		private readonly _usageService: CacheUsageRedisService,
		private readonly _selfHosted: boolean,
	) {}

	public async syncAll(
	): Promise<void> {
		const networks: { id: string; subscriptionType: ESubscriptionType; }[] = await this._networkRepository.readAllSubscriptionTypes();

		await Promise.all(networks.map((network): Promise<void> =>
			this._usageService.writeLimits(
				network.id,
				this._selfHosted ? {} : CACHE_LIMITS[network.subscriptionType],
			),
		));
	}

}
