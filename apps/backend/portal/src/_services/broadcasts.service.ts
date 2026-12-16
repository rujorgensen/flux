import type { IBroadcastStats } from '@flux/shared/media';
import type { TNetworkId_S, TBroadcastName } from '@flux/shared/types';
import {
	type IBroadcastSummary,
	BroadcastRepository,
	type RedisConnection,
	getMeshRedisConnection,
} from '@flux/mesh';
import type { RedisClient } from 'bun';
import {
	type IBroadcastLimits,
	type IBroadcastUsage,
	BroadcastUsageRedisService,
	currentMonth,
} from '@flux/mesh/store/redis/network-usage';

export interface IPortalBroadcast extends IBroadcastSummary {
	/** What the Relay measured in the last few seconds, or null without Members on the Relay. */
	readonly stats: IBroadcastStats | null;
}

export interface IPortalBroadcasts {
	readonly broadcasts: IPortalBroadcast[];
	/** This month's metering for the network. */
	readonly usage: IBroadcastUsage;
	/** From the network's subscription. */
	readonly limits: IBroadcastLimits;
}

/**
 * The Broadcasts of a network, as the REST API answers them and the live
 * channel publishes them (FLUX-29, FLUX-51): one assembly for both.
 */
export class BroadcastsService {

	private readonly _broadcastRepository: BroadcastRepository;
	private readonly _broadcastUsageService: BroadcastUsageRedisService;

	constructor(
		redisConnection: RedisConnection,
	) {
		this._broadcastRepository = new BroadcastRepository(redisConnection);

		// The raw Bun client, as in live-updates.class.ts.
		this._broadcastUsageService = new BroadcastUsageRedisService(
			(redisConnection as unknown as { cacheClient: { client: RedisClient; }; }).cacheClient.client,
		);
	}

	/** The Broadcasts, the usage and the limits of the network. */
	public async read(
		networkId: TNetworkId_S,
	): Promise<IPortalBroadcasts> {
		const summaries: IBroadcastSummary[] = await this._broadcastRepository.readAll(networkId);
		const stats: (IBroadcastStats | undefined)[] = await this._broadcastUsageService.readStats(networkId, summaries.map((broadcast: IBroadcastSummary): string => broadcast.name));

		return {
			broadcasts: summaries.map((summary: IBroadcastSummary, i: number): IPortalBroadcast => ({ ...summary, stats: stats[i] ?? null })),
			usage: await this._broadcastUsageService.readUsage(networkId, currentMonth()),
			limits: await this._broadcastUsageService.readLimits(networkId),
		};
	}

	/**
	 * Removes the Broadcast from the store. False when it did not exist.
	 * The caller tells the joined Members, as the Mesh's 'b-delete' does.
	 */
	public async delete(
		networkId: TNetworkId_S,
		name: TBroadcastName,
	): Promise<boolean> {
		return this._broadcastRepository.delete(networkId, name);
	}

}

/** One shared instance: the REST API and the live channel publisher. */
export const broadcastsService: BroadcastsService = new BroadcastsService(getMeshRedisConnection());
