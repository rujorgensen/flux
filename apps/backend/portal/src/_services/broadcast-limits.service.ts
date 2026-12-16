import type { ESubscriptionType } from '@prisma-types/flux';
import type {
	BroadcastUsageRedisService,
	IBroadcastLimits,
} from '@flux/mesh/store/redis/network-usage';
import type { NetworkRepository } from '../repository/network.repository';

const GB: number = 1_000_000_000;

/**
 * Broadcast limits per subscription (ADR-0006, FLUX-29). First values, to be
 * tuned: there are no external users yet.
 */
const BROADCAST_LIMITS: Readonly<Record<ESubscriptionType, IBroadcastLimits>> = {
	FREE: { liveBroadcasts: 2, receiversPerBroadcast: 5, ingestKbps: 4_000, transferBytesPerMonth: 10 * GB },
	MEDIUM: { liveBroadcasts: 10, receiversPerBroadcast: 25, ingestKbps: 8_000, transferBytesPerMonth: 250 * GB },
	HIGH: { liveBroadcasts: 50, receiversPerBroadcast: 100, ingestKbps: 16_000, transferBytesPerMonth: 2_000 * GB },
};

/**
 * Writes each network's limits to the Mesh's Redis, where the Mesh and the Relay read them.
 *
 * A self-hosted instance has no plan: its sync clears the limits, so the
 * Relay enforces none — also the limits an earlier run wrote.
 */
export class BroadcastLimitsService {

	constructor(
		private readonly _networkRepository: NetworkRepository,
		private readonly _usageService: BroadcastUsageRedisService,
		// The deployment mode, `FLUX_SELF_HOSTED`.
		private readonly _selfHosted: boolean,
	) {}

	public async syncAll(
	): Promise<void> {
		const networks: { id: string; subscriptionType: ESubscriptionType; }[] = await this._networkRepository.readAllSubscriptionTypes();

		await Promise.all(networks.map((network): Promise<void> =>
			this._usageService.writeLimits(
				network.id,
				this._selfHosted ? {} : BROADCAST_LIMITS[network.subscriptionType],
			),
		));
	}

}
