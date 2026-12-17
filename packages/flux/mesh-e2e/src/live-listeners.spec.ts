/**
 * The listener counts the Portal shows (FLUX-76) on a real Redis: the network count sums the Processes,
 * and a released Process takes only its own share off.
 */
import { LiveListenersRedisService } from '@flux/mesh/store/redis/network-usage';
import { RedisClient } from 'bun';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'bun:test';

const NETWORK: string = 'live-listeners';

describe('LiveListenersRedisService', () => {
	let client: RedisClient;
	let listeners: LiveListenersRedisService;

	beforeAll(() => {
		client = new RedisClient(globalThis['infrastructureRedisURL']!);
		listeners = new LiveListenersRedisService(client);
	});

	afterAll(() => {
		client.close();
	});

	it('sums the Processes, keeps keys and collections apart, and releases one Process once', async () => {
		await listeners.change('m/1', NETWORK, 'subscriber', 'sensor', 1);
		await listeners.change('m/1', NETWORK, 'subscriber', 'sensor', 1);
		await listeners.change('m/2', NETWORK, 'subscriber', 'sensor', 1);
		await listeners.change('m/2', NETWORK, 'writer', 'sensor', 1);
		// A collection with the same name as the key.
		await listeners.change('m/1', NETWORK, 'handle', 'sensor', 1);

		expect(await listeners.read(NETWORK)).toEqual({
			cacheKeys: new Map([['sensor', { subscribers: 3, writers: 1 }]]),
			collections: new Map([['sensor', { handles: 1 }]]),
		});

		await listeners.change('m/1', NETWORK, 'handle', 'sensor', -1);
		// Two releasers at once take the share off once.
		await Promise.all([listeners.releaseProcess('m/2'), listeners.releaseProcess('m/2')]);

		expect(await listeners.read(NETWORK)).toEqual({
			cacheKeys: new Map([['sensor', { subscribers: 2, writers: 0 }]]),
			collections: new Map(),
		});

		await listeners.releaseProcess('m/1');

		expect(await listeners.read(NETWORK)).toEqual({ cacheKeys: new Map(), collections: new Map() });
		expect(await client.exists('~/machines/processes/m/1/live-listeners')).toBe(false);
	});
});
