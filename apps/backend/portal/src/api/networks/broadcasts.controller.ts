import { Elysia } from 'elysia';
import type { RedisClient } from 'bun';
import type { IBroadcastStats } from '@flux/shared/media';
import { BROADCAST_STATE, isBroadcastName, type TNetworkId_S, type TProcessAddress } from '@flux/shared/types';
import {
	type IBroadcastSummary,
	type RedisConnection,
	type TGlobalChannel,
	BroadcastRepository,
	getMeshRedisConnection,
} from '@flux/mesh';
import {
	type IBroadcastLimits,
	type IBroadcastUsage,
	BroadcastUsageRedisService,
	currentMonth,
} from '@flux/mesh/store/redis/network-usage';
import { betterAuth } from '../../_decorators/auth.decorator';
import { networkRepository } from '../../_decorators/network-service.decorator';
import { networkIdValidatorPlugin } from './plugins';

interface IPortalBroadcast extends IBroadcastSummary {
	/** What the Relay measured in the last few seconds, or null without Members on the Relay. */
	readonly stats: IBroadcastStats | null;
}

interface IPortalBroadcasts {
	readonly broadcasts: IPortalBroadcast[];
	/** This month's metering for the network. */
	readonly usage: IBroadcastUsage;
	/** From the network's subscription. */
	readonly limits: IBroadcastLimits;
}

const redisConnection_: RedisConnection = getMeshRedisConnection();
const broadcastRepository: BroadcastRepository = new BroadcastRepository(redisConnection_);
// The raw Bun client, as in live-updates.class.ts.
const broadcastUsageService: BroadcastUsageRedisService = new BroadcastUsageRedisService(
	(redisConnection_ as unknown as { cacheClient: { client: RedisClient; }; }).cacheClient.client,
);

/** Broadcasts of a network (ADR-0006, FLUX-29), for its members only. */
export const networkBroadcastController = new Elysia({ prefix: '/api/networks/:networkId/broadcasts' })
	.use(betterAuth)
	.use(networkIdValidatorPlugin)

	/**
	 * '/api/networks/:networkId/broadcasts'
	 */
	.get(
		'',
		async ({ networkId, user, status }) => {
			if (!await networkRepository.isMember(user.id, networkId)) {
				return status(404);
			}

			const summaries: IBroadcastSummary[] = await broadcastRepository.readAll(networkId as TNetworkId_S);
			const stats: (IBroadcastStats | undefined)[] = await broadcastUsageService.readStats(networkId, summaries.map((b: IBroadcastSummary): string => b.name));

			return {
				broadcasts: summaries.map((summary: IBroadcastSummary, i: number): IPortalBroadcast => ({ ...summary, stats: stats[i] ?? null })),
				usage: await broadcastUsageService.readUsage(networkId, currentMonth()),
				limits: await broadcastUsageService.readLimits(networkId),
			} satisfies IPortalBroadcasts;
		},
		{
			auth: true,
		},
	)

	/**
	 * '/api/networks/:networkId/broadcasts/:broadcastName'
	 *
	 * Cleans up a forgotten Broadcast (FLUX-51): only one that is offline,
	 * because a live one belongs to its Authority.
	 */
	.delete(
		'/:broadcastName',
		async ({ networkId, params, user, status }) => {
			const broadcastName: string = params.broadcastName;

			if (!await networkRepository.isMember(user.id, networkId)) {
				return status(404);
			}

			if (!isBroadcastName(broadcastName)) {
				return status(400);
			}

			const broadcasts: IBroadcastSummary[] = await broadcastRepository.readAll(networkId as TNetworkId_S);
			const broadcast: IBroadcastSummary | undefined = broadcasts.find((other: IBroadcastSummary): boolean => other.name === broadcastName);

			if (!broadcast) {
				return status(404);
			}

			if (broadcast.broadcaster !== undefined) {
				return status(409);
			}

			if (await broadcastRepository.delete(networkId as TNetworkId_S, broadcastName)) {
				// Tell the joined Members on every Mesh Process, like the Mesh's 'b-delete' does.
				await redisConnection_.publishWebsocketChannelEvent(
					'portal' as TProcessAddress,
					`networks/${networkId}/broadcasts/${broadcastName}` as TGlobalChannel,
					`${BROADCAST_STATE}:${broadcastName}:deleted`,
				);
			}

			return status(204);
		},
		{
			auth: true,
		},
	);
