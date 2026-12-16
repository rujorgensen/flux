import { Elysia } from 'elysia';
import { BROADCAST_STATE, isBroadcastName, type TNetworkId_S, type TProcessAddress } from '@flux/shared/types';
import {
	type RedisConnection,
	type TGlobalChannel,
	getMeshRedisConnection,
} from '@flux/mesh';
import {
	type IPortalBroadcasts,
	broadcastsService,
} from '../../_services/broadcasts.service';
import { betterAuth } from '../../_decorators/auth.decorator';
import { networkRepository } from '../../_decorators/network-service.decorator';
import { networkIdValidatorPlugin } from './plugins';

const redisConnection_: RedisConnection = getMeshRedisConnection();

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

			return await broadcastsService.read(networkId as TNetworkId_S) satisfies IPortalBroadcasts;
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

			const broadcasts: IPortalBroadcasts = await broadcastsService.read(networkId as TNetworkId_S);
			const broadcast = broadcasts.broadcasts.find((other) => other.name === broadcastName);

			if (!broadcast) {
				return status(404);
			}

			if (broadcast.broadcaster !== undefined) {
				return status(409);
			}

			if (await broadcastsService.delete(networkId as TNetworkId_S, broadcastName)) {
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
