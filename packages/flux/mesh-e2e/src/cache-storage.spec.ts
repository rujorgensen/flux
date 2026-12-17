/**
 * The storage sum of the Live Cache on a real Redis (FLUX-80): no key name can overwrite it, and a hash
 * from before FLUX-80 gets its sum again on the first write.
 */
import { CacheUsageRedisService } from '@flux/mesh/store/redis/network-usage';
import { RedisClient } from 'bun';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'bun:test';

describe('CacheUsageRedisService storage', () => {
	let client: RedisClient;
	let usage: CacheUsageRedisService;

	beforeAll(() => {
		client = new RedisClient(globalThis['infrastructureRedisURL']!);
		usage = new CacheUsageRedisService(client);
	});

	afterAll(() => {
		client.close();
	});

	it('keeps the sum when a key is named totalBytes, and refuses past the quota', async () => {
		const network: string = 'storage-total-name';

		expect(await usage.applyWrite(network, 'big', 900, 1_000)).toBe(900);
		expect(await usage.applyWrite(network, 'totalBytes', 1, 1_000)).toBe(901);
		expect(await usage.applyWrite(network, 'more', 200, 1_000)).toBe(-1);

		expect(await usage.readStorageBytes(network)).toBe(901);
		expect(await usage.readStorageEntries(network)).toEqual({ big: 900, totalBytes: 1 });

		await usage.removeKey(network, 'totalBytes');
		await usage.removeKey(network, 'absent');
		expect(await usage.readStorageBytes(network)).toBe(900);
		expect(await usage.readStorageEntries(network)).toEqual({ big: 900 });
	});

	it('sums a hash from before FLUX-80 again on its first write', async () => {
		const network: string = 'storage-total-legacy';
		const hash: string = `networks/${network}/cache-storage`;

		// The old layout, with a sum a key named totalBytes broke.
		await client.hset(hash, { 'a': '100', 'collection/todos': '50', 'totalBytes': '1' });
		expect(await usage.readStorageBytes(network)).toBe(1);
		expect(await usage.readStorageEntries(network)).toEqual({ 'a': 100, 'collection/todos': 50 });

		expect(await usage.applyWrite(network, 'b', 10, 0)).toBe(160);
		expect(await usage.readStorageBytes(network)).toBe(160);
		expect(await usage.readStorageEntries(network)).toEqual({ 'a': 100, 'collection/todos': 50, 'b': 10 });
	});

	it('keeps the sum of a hash from before FLUX-80 when its first write is refused', async () => {
		const network: string = 'storage-total-legacy-refused';

		await client.hset(`networks/${network}/cache-storage`, { a: '900', totalBytes: '900' });

		expect(await usage.applyWrite(network, 'b', 200, 1_000)).toBe(-1);
		expect(await usage.readStorageBytes(network)).toBe(900);
		expect(await usage.readStorageEntries(network)).toEqual({ a: 900 });
	});
});
