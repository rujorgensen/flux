import { isSelfHosted } from '@backend/portal/auth';
import Elysia from 'elysia';
import { NetworkRepository } from '../repository/network.repository';
import { getPortalPgRepository } from '@backend/core/prisma';
import { getMeshRedisConnection, RedisConnection } from '@flux/mesh';
import { NetworkChannelService } from '@flux/mesh/store/redis/network-channel';
import { NetworkService } from '../_services/network.service';
import { NetworkAgentRedisService } from '@flux/mesh/store/redis/network-agent';
import { NetworkAuthorityRedisService } from '@flux/mesh/store/redis/network-authority';
import { getNetworkTokenServiceInstance } from '@backend/features/network';
import { getMeshBunRedisConnection } from '@flux/mesh/core/redis';
import { BroadcastUsageRedisService, CacheUsageRedisService, LiveListenersRedisService } from '@flux/mesh/store/redis/network-usage';
import { BroadcastLimitsService } from '../_services/broadcast-limits.service';
import { CacheLimitsService } from '../_services/cache-limits.service';
import { UsageService } from '../_services/usage.service';

// * Connection
const redisConnection_: RedisConnection = getMeshRedisConnection();

// * Repositories
export const networkRepository: NetworkRepository = new NetworkRepository(
	getPortalPgRepository(),
);

// * Services
const networkChannelRedisService: NetworkChannelService = new NetworkChannelService(
	redisConnection_,
);

const networkAgentService: NetworkAgentRedisService = new NetworkAgentRedisService(
	redisConnection_,
);

const networkAuthorityService: NetworkAuthorityRedisService = new NetworkAuthorityRedisService(
	redisConnection_,
);

export const networkService: NetworkService = new NetworkService(
	networkAgentService,
	networkChannelRedisService,
	networkAuthorityService,
);

export const broadcastLimitsService: BroadcastLimitsService = new BroadcastLimitsService(
	networkRepository,
	new BroadcastUsageRedisService((await getMeshBunRedisConnection()).client),
	isSelfHosted,
);

export const cacheLimitsService: CacheLimitsService = new CacheLimitsService(
	networkRepository,
	new CacheUsageRedisService((await getMeshBunRedisConnection()).client),
	isSelfHosted,
);

export const usageService: UsageService = new UsageService(
	new CacheUsageRedisService((await getMeshBunRedisConnection()).client),
	new LiveListenersRedisService((await getMeshBunRedisConnection()).client),
);

export const networkDecorator = new Elysia()
	.decorate('serviceProviders', {
		networkRepository,
		broadcastLimitsService,
		networkService,
		networkTokenService: getNetworkTokenServiceInstance(),
		cacheLimitsService,
		usageService,
		networkAgentService,
		networkAuthorityService,
	})
	;
