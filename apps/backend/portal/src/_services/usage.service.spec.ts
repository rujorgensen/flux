import { describe, expect, it } from 'bun:test';
import type { CacheUsageRedisService } from '@flux/mesh/store/redis/network-usage';
import type { TNetworkId_S } from '@flux/shared/types';
import { type IUsageResponse, UsageService } from './usage.service';

describe('UsageService', () => {
	it('splits the stored entries into collections and cache keys, largest first, and sums the transfer parts', async () => {
		const redis = {
			readBroadcastEgressBytes: () => Promise.resolve(2_000),
			readWrittenBytes: () => Promise.resolve(300),
			readTransferBytesPerMonth: () => Promise.resolve(10_000),
			readStorageBytes: () => Promise.resolve(1_111),
			readLimits: () => Promise.resolve({ cacheStorageBytes: 5_000 }),
			readStorageEntries: () => Promise.resolve({ 'small-key': 1, 'collection/todos': 100, 'big-key': 10, 'collection/log': 1_000 }),
		} as unknown as CacheUsageRedisService;

		const usage: IUsageResponse = await new UsageService(redis).readUsage('net' as TNetworkId_S);

		expect(usage.transfer).toEqual({ broadcastBytes: 2_000, cacheBytes: 300, limitBytes: 10_000 });
		expect(usage.storage.usedBytes).toBe(1_111);
		expect(usage.storage.limitBytes).toBe(5_000);
		expect(usage.storage.collections).toEqual([{ name: 'log', bytes: 1_000 }, { name: 'todos', bytes: 100 }]);
		expect(usage.storage.cacheKeys).toEqual([{ name: 'big-key', bytes: 10 }, { name: 'small-key', bytes: 1 }]);
		expect(usage.month).toMatch(/^\d{4}-\d{2}$/);
	});
});
