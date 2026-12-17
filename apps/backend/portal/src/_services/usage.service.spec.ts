import { describe, expect, it } from 'bun:test';
import type { CacheUsageRedisService, LiveListenersRedisService } from '@flux/mesh/store/redis/network-usage';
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

		const listeners = {
			read: () =>
				Promise.resolve({
					// `idle` has listeners and no value yet; `big-key` has both.
					cacheKeys: new Map([['big-key', { subscribers: 3, writers: 1 }], ['idle', { subscribers: 1, writers: 0 }]]),
					collections: new Map([['todos', { handles: 2 }]]),
				}),
		} as unknown as LiveListenersRedisService;

		const usage: IUsageResponse = await new UsageService(redis, listeners).readUsage('net' as TNetworkId_S);

		expect(usage.transfer).toEqual({ broadcastBytes: 2_000, cacheBytes: 300, limitBytes: 10_000 });
		expect(usage.storage.usedBytes).toBe(1_111);
		expect(usage.storage.limitBytes).toBe(5_000);
		expect(usage.storage.collections).toEqual([{ name: 'log', bytes: 1_000, handles: 0 }, { name: 'todos', bytes: 100, handles: 2 }]);
		expect(usage.storage.cacheKeys).toEqual([
			{ name: 'big-key', bytes: 10, subscribers: 3, writers: 1 },
			{ name: 'small-key', bytes: 1, subscribers: 0, writers: 0 },
			{ name: 'idle', bytes: 0, subscribers: 1, writers: 0 },
		]);
		expect(usage.month).toMatch(/^\d{4}-\d{2}$/);
	});
});
