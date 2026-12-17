import { describe, expect, it } from 'bun:test';
import {
	CACHE_DELETE,
	CACHE_JOIN,
	CACHE_LEAVE,
	CACHE_SET,
	CACHE_WRITER_OPEN,
	type TCacheKeyName,
	type TNetworkId_S,
} from '@flux/shared/types';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { GlobalChannelPubsub } from '../../routing/global-channel/global-channel-pubsub.class';
import type { CacheStore } from './cache-store.class';
import type { CacheUsageRedisService } from '@flux/mesh/store/redis/network-usage';
import { CacheService, type TCacheRole } from './cache.service';

const NETWORK: TNetworkId_S = 'network' as TNetworkId_S;

interface IHarness {
	service: CacheService;
	// The usage "Redis": storage bytes per key, written bytes, and limits.
	storage: Map<string, number>;
	writtenBytes: number;
	storageLimitBytes: number | undefined;
	transferBytesPerMonth: number | undefined;
	egressBytes: number;
	// Everything the service told its collaborators, in order.
	calls: string[];
	// The "Redis" store: key → payload.
	store: Map<string, string>;
	// Authorize answers by role and key; default allows everything.
	authorize: (role: TCacheRole, keyName: TCacheKeyName) => unknown;
	// How often the Authority was asked, as `{role}:{key}`.
	authorizeCalls: string[];
	// The messages fanned out on a topic.
	published: [string, string][];
	// The network-wide metering events.
	networkEvents: string[];
	// The topics with a Redis subscription.
	listening: Set<string>;
	// The listener counts the Portal shows, as `{role}:{key}` = count.
	listeners: Map<string, number>;
}

function setup(): IHarness {
	const calls: string[] = [];
	const store: Map<string, string> = new Map();
	const authorizeCalls: string[] = [];
	const published: [string, string][] = [];
	const networkEvents: string[] = [];
	const listening: Set<string> = new Set();

	const cacheStore = {
		read: (_networkId: string, keyName: string) => {
			calls.push(`read ${keyName}`);

			return Promise.resolve(store.get(`${NETWORK}/${keyName}`) ?? null);
		},
		write: (_networkId: string, keyName: string, payload: string) => {
			calls.push(`write ${keyName}`);
			store.set(`${NETWORK}/${keyName}`, payload);

			return Promise.resolve();
		},
		remove: (_networkId: string, keyName: string) => {
			calls.push(`remove ${keyName}`);
			store.delete(`${NETWORK}/${keyName}`);

			return Promise.resolve();
		},
	} as unknown as CacheStore;

	const pubsub = {
		listen: (topic: string) => {
			listening.add(topic);

			return Promise.resolve();
		},
		unlisten: (topic: string) => {
			listening.delete(topic);

			return Promise.resolve();
		},
		publish: (topic: string, message: string, _ws?: unknown) => {
			published.push([topic, message]);

			return Promise.resolve();
		},
	} as unknown as GlobalChannelPubsub;

	const storage: Map<string, number> = new Map();
	const harness: IHarness = {
		calls,
		store,
		authorizeCalls,
		published,
		networkEvents,
		listening,
		listeners: new Map(),
		storage,
		writtenBytes: 0,
		storageLimitBytes: undefined,
		transferBytesPerMonth: undefined,
		egressBytes: 0,
		authorize: (): unknown => true,
		service: undefined as unknown as CacheService,
	};

	const usage = {
		readLimits: (_networkId: string) => Promise.resolve({ cacheStorageBytes: harness.storageLimitBytes }),
		applyWrite: (_networkId: string, keyName: string, bytes: number, limit: number | undefined): Promise<number> => {
			const total: number = [...storage.values()].reduce((sum: number, value: number): number => sum + value, 0) - (storage.get(keyName) ?? 0) + bytes;

			if ((limit !== undefined) && (total > limit)) {
				return Promise.resolve(-1);
			}

			storage.set(keyName, bytes);

			return Promise.resolve(total);
		},
		removeKey: (_networkId: string, keyName: string): Promise<void> => {
			storage.delete(keyName);

			return Promise.resolve();
		},
		increaseWrittenBytes: (_networkId: string, bytes: number): Promise<void> => {
			harness.writtenBytes += bytes;

			return Promise.resolve();
		},
		readStorageBytes: (): Promise<number> => Promise.resolve([...storage.values()].reduce((sum: number, value: number): number => sum + value, 0)),
		readWrittenBytes: (): Promise<number> => Promise.resolve(harness.writtenBytes),
		readBroadcastEgressBytes: (): Promise<number> => Promise.resolve(harness.egressBytes),
		readTransferBytesPerMonth: (): Promise<number | undefined> => Promise.resolve(harness.transferBytesPerMonth),
		transferAllows: (_networkId: string, bytes: number): Promise<boolean> => Promise.resolve((harness.transferBytesPerMonth === undefined) || ((harness.egressBytes + harness.writtenBytes + bytes) <= harness.transferBytesPerMonth)),
	} as unknown as CacheUsageRedisService;

	harness.service = new CacheService(
		cacheStore,
		pubsub,
		{
			publishGlobal: (_networkId: string, _channel: string, message: string) => {
				networkEvents.push(message);

				return Promise.resolve(1);
			},
		} as unknown as import('../../routing/redis/redis-connection.class').RedisConnection,
		(_ws: TConnectedClientSocket, role: TCacheRole, keyName: TCacheKeyName) => {
			authorizeCalls.push(`${role}:${keyName}`);

			return Promise.resolve(harness.authorize(role, keyName));
		},
		usage,
		(_ws: TConnectedClientSocket, role: string, name: string, delta: number) => {
			const count: number = (harness.listeners.get(`${role}:${name}`) ?? 0) + delta;

			if (count === 0) {
				harness.listeners.delete(`${role}:${name}`);
			} else {
				harness.listeners.set(`${role}:${name}`, count);
			}
		},
	);

	return harness;
}

/** A socket that records what it is sent in `sent` and what it subscribed to. */
function socket(
	id: string,
	sent: string[] = [],
): TConnectedClientSocket {
	return {
		readyState: 1,
		data: { id, networkId: NETWORK, address: `machine/1/${id}`, broadcasts: new Map(), isAuthority: false },
		send: (message: string) => sent.push(message),
		subscribe: (topic: string) => {
			sent.push(`sub:${topic}`);

			return undefined;
		},
		unsubscribe: (topic: string) => {
			sent.push(`unsub:${topic}`);

			return undefined;
		},
		close: () => undefined,
	} as unknown as TConnectedClientSocket;
}

const KEY: TCacheKeyName = 'sensor' as TCacheKeyName;
const topic: string = `networks/${NETWORK}/cache/${KEY}`;

/** Opens an approved writer on the socket, then forgets its c-wok answer. */
async function openWriter(
	service: CacheService,
	ws: TConnectedClientSocket,
	sent: string[],
): Promise<void> {
	await service.handle(ws, CACHE_WRITER_OPEN, KEY);
	expect(sent).toEqual([`c-wok:${KEY}`]);
	sent.length = 0;
}

describe('CacheService', () => {
	it('answers a join with the current value and subscribes to the topic', async () => {
		const { service, store, listening } = setup();
		store.set(`${NETWORK}/${KEY}`, '{"celsius":21.4}');
		const sent: string[] = [];
		const ws = socket('a', sent);

		await service.handle(ws, CACHE_JOIN, KEY);

		expect(sent).toEqual([
			`c-cur:${KEY}:{"celsius":21.4}`,
			`sub:${topic}`,
		]);
		expect([...listening]).toEqual([topic]);
	});

	it('answers a join on an absent key with no payload segment', async () => {
		const { service } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);

		await service.handle(ws, CACHE_JOIN, KEY);

		expect(sent[0]).toBe(`c-cur:${KEY}`);
	});

	it('answers a repeat join with the current value again, without a second subscription', async () => {
		const { service, store } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);

		await service.handle(ws, CACHE_JOIN, KEY);
		store.set(`${NETWORK}/${KEY}`, '{"v":2}');
		await service.handle(ws, CACHE_JOIN, KEY);

		expect(sent.filter((m: string) => m.startsWith('c-cur'))).toEqual([
			`c-cur:${KEY}`,
			`c-cur:${KEY}:{"v":2}`,
		]);
		// One subscription, one topic member.
		expect(sent.filter((m: string) => m.startsWith('sub:'))).toEqual([`sub:${topic}`]);
	});

	it('asks the Authority on a join, and keeps the approval for the socket', async () => {
		const { service, authorizeCalls } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);

		await service.handle(ws, CACHE_JOIN, KEY);
		await service.handle(ws, CACHE_LEAVE, KEY);
		await service.handle(ws, CACHE_JOIN, KEY);

		expect(authorizeCalls).toEqual([`subscriber:${KEY}`]);
		expect(sent.filter((m: string) => m.startsWith('c-cur'))).toEqual([`c-cur:${KEY}`, `c-cur:${KEY}`]);
	});

	it('refuses a join the Authority does not approve: no value, no subscription, and asks again next time', async () => {
		const harness = setup();
		harness.store.set(`${NETWORK}/${KEY}`, '{"v":1}');
		harness.authorize = (): unknown => false;
		const sent: string[] = [];
		const ws = socket('a', sent);

		await harness.service.handle(ws, CACHE_JOIN, KEY);
		await harness.service.handle(ws, CACHE_JOIN, KEY);

		expect(sent).toEqual([
			`c-err:c-join:${KEY}:not-authorized`,
			`c-err:c-join:${KEY}:not-authorized`,
		]);
		expect(harness.calls).toEqual([]);
		expect([...harness.listening]).toEqual([]);
		expect(harness.authorizeCalls).toEqual([`subscriber:${KEY}`, `subscriber:${KEY}`]);
	});

	it('refuses a join when the Authority throws', async () => {
		const harness = setup();
		harness.authorize = (): unknown => {
			throw new Error('down');
		};
		const sent: string[] = [];
		const ws = socket('a', sent);

		await harness.service.handle(ws, CACHE_JOIN, KEY);

		expect(sent).toEqual([`c-err:c-join:${KEY}:not-authorized`]);
		expect([...harness.listening]).toEqual([]);
	});

	it('keeps both approvals and subscriptions when two keys open on one socket at once', async () => {
		const { service, store, listening } = setup();
		const other: TCacheKeyName = 'other' as TCacheKeyName;
		const sent: string[] = [];
		const ws = socket('a', sent);

		await Promise.all([
			service.handle(ws, CACHE_WRITER_OPEN, KEY),
			service.handle(ws, CACHE_WRITER_OPEN, other),
			service.handle(ws, CACHE_JOIN, KEY),
			service.handle(ws, CACHE_JOIN, other),
		]);
		await service.handle(ws, CACHE_SET, `${KEY}:{"v":1}`);
		await service.handle(ws, CACHE_SET, `${other}:{"v":2}`);

		expect(store.get(`${NETWORK}/${KEY}`)).toBe('{"v":1}');
		expect(store.get(`${NETWORK}/${other}`)).toBe('{"v":2}');

		// Both subscriptions are known, so a close releases both topics.
		service.leaveAll(ws);
		expect([...listening]).toEqual([]);
	});

	it('does not subscribe a socket that closed while its join waited for the Authority', async () => {
		const harness = setup();
		let approve: (value: boolean) => void = (): void => undefined;
		harness.authorize = (): unknown =>
			new Promise((resolve: (value: boolean) => void): void => {
				approve = resolve;
			});
		const ws = socket('a');

		const joining: Promise<void> = harness.service.handle(ws, CACHE_JOIN, KEY);
		await Bun.sleep(0);
		harness.service.leaveAll(ws);
		approve(true);
		await joining;

		expect([...harness.listening]).toEqual([]);
	});

	it('keeps a subscriber approval apart from a writer approval', async () => {
		const harness = setup();
		harness.authorize = (role: TCacheRole): unknown => role === 'subscriber';
		const sent: string[] = [];
		const ws = socket('a', sent);

		await harness.service.handle(ws, CACHE_JOIN, KEY);
		await harness.service.handle(ws, CACHE_WRITER_OPEN, KEY);

		expect(sent).toEqual([`c-cur:${KEY}`, `sub:${topic}`, `c-err:c-wr:${KEY}:not-authorized`]);
	});

	it('asks the Authority when a writer opens, then writes through without asking again', async () => {
		const { service, store, published, authorizeCalls } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);

		await openWriter(service, ws, sent);
		expect(authorizeCalls).toEqual([`writer:${KEY}`]);

		await service.handle(ws, CACHE_SET, `${KEY}:{"celsius":22}`);
		await service.handle(ws, CACHE_SET, `${KEY}:{"celsius":23}`);

		expect(store.get(`${NETWORK}/${KEY}`)).toBe('{"celsius":23}');
		expect(published).toEqual([
			[topic, `c-upd:${KEY}:{"celsius":22}`],
			[topic, `c-upd:${KEY}:{"celsius":23}`],
		]);
		expect(authorizeCalls).toEqual([`writer:${KEY}`]);

		// A repeat open answers c-wok again from the kept approval.
		await service.handle(ws, CACHE_WRITER_OPEN, KEY);
		expect(sent).toEqual([`c-wok:${KEY}`]);
		expect(authorizeCalls).toEqual([`writer:${KEY}`]);
	});

	it('refuses a writer open when the Authority does not approve, and asks again on the next open', async () => {
		const harness = setup();
		harness.authorize = (): unknown => false;
		const sent: string[] = [];
		const ws = socket('a', sent);

		await harness.service.handle(ws, CACHE_WRITER_OPEN, KEY);
		await harness.service.handle(ws, CACHE_WRITER_OPEN, KEY);

		expect(sent).toEqual([
			`c-err:c-wr:${KEY}:not-authorized`,
			`c-err:c-wr:${KEY}:not-authorized`,
		]);
		expect(harness.authorizeCalls).toEqual([`writer:${KEY}`, `writer:${KEY}`]);
	});

	it('refuses a writer open when the Authority throws', async () => {
		const harness = setup();
		harness.authorize = (): unknown => {
			throw new Error('down');
		};
		const sent: string[] = [];
		const ws = socket('a', sent);

		await harness.service.handle(ws, CACHE_WRITER_OPEN, KEY);

		expect(sent).toEqual([`c-err:c-wr:${KEY}:not-authorized`]);
	});

	it('refuses a set or delete without an approved writer, and does not ask the Authority', async () => {
		const harness = setup();
		harness.store.set(`${NETWORK}/${KEY}`, '{"v":1}');
		const sent: string[] = [];
		const ws = socket('a', sent);

		await harness.service.handle(ws, CACHE_SET, `${KEY}:{"celsius":22}`);
		await harness.service.handle(ws, CACHE_DELETE, KEY);

		expect(harness.store.get(`${NETWORK}/${KEY}`)).toBe('{"v":1}');
		expect(harness.published).toEqual([]);
		expect(sent).toEqual([
			`c-err:c-set:${KEY}:not-authorized`,
			`c-err:c-del:${KEY}:not-authorized`,
		]);
		expect(harness.authorizeCalls).toEqual([]);
	});

	it('keeps an approved writer to its own socket', async () => {
		const { service, store } = setup();
		const sentA: string[] = [];
		const sentB: string[] = [];
		const a = socket('a', sentA);
		const b = socket('b', sentB);

		await openWriter(service, a, sentA);
		await service.handle(b, CACHE_SET, `${KEY}:{"from":"b"}`);

		expect(store.get(`${NETWORK}/${KEY}`)).toBeUndefined();
		expect(sentB).toEqual([`c-err:c-set:${KEY}:not-authorized`]);
	});

	it('refuses a write above the 1 MB value cap', async () => {
		const { service, store, published } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);
		await openWriter(service, ws, sent);
		const huge: string = 'x'.repeat(1024 * 1024 + 1);

		await service.handle(ws, CACHE_SET, `${KEY}:${huge}`);

		expect(store.get(`${NETWORK}/${KEY}`)).toBeUndefined();
		expect(published).toEqual([]);
		expect(sent).toEqual([`c-err:c-set:${KEY}:value-too-large`]);
	});

	it('deletes the key and fans c-gone out', async () => {
		const { service, store, published } = setup();
		store.set(`${NETWORK}/${KEY}`, '{"v":1}');
		const sent: string[] = [];
		const ws = socket('a', sent);
		await openWriter(service, ws, sent);

		await service.handle(ws, CACHE_DELETE, KEY);

		expect(store.has(`${NETWORK}/${KEY}`)).toBe(false);
		expect(published).toEqual([[topic, `c-gone:${KEY}`]]);
	});

	it('refuses a write above the storage quota and changes nothing', async () => {
		const harness = setup();
		harness.storageLimitBytes = 10;
		const sent: string[] = [];
		const ws = socket('a', sent);
		await openWriter(harness.service, ws, sent);

		await harness.service.handle(ws, CACHE_SET, `${KEY}:${'x'.repeat(20)}`);

		expect(harness.store.get(`${NETWORK}/${KEY}`)).toBeUndefined();
		expect(harness.published).toEqual([]);
		expect(sent).toEqual([`c-err:c-set:${KEY}:quota-exceeded`]);
		expect(harness.writtenBytes).toBe(0);
	});

	it('counts written bytes toward the transfer allowance and refuses at the limit', async () => {
		const harness = setup();
		harness.transferBytesPerMonth = 30;
		harness.egressBytes = 10;
		const sent: string[] = [];
		const ws = socket('a', sent);
		await openWriter(harness.service, ws, sent);

		// 15 bytes fit under the allowance of 30 with 10 used.
		await harness.service.handle(ws, CACHE_SET, `${KEY}:${'x'.repeat(15)}`);
		expect(harness.writtenBytes).toBe(15);

		// Another 15 would reach 40: refused, and nothing is stored.
		await harness.service.handle(ws, CACHE_SET, `${KEY}:${'y'.repeat(15)}`);
		expect(harness.writtenBytes).toBe(15);
		expect(sent).toEqual([`c-err:c-set:${KEY}:quota-exceeded`]);
	});

	it('releases the storage of a deleted key', async () => {
		const harness = setup();
		harness.storageLimitBytes = 10;
		const sent: string[] = [];
		const ws = socket('a', sent);
		await openWriter(harness.service, ws, sent);

		await harness.service.handle(ws, CACHE_SET, `${KEY}:${'x'.repeat(10)}`);
		await harness.service.handle(ws, CACHE_DELETE, KEY);
		expect(harness.storage.get(KEY)).toBeUndefined();

		// The freed bytes are available again.
		await harness.service.handle(ws, CACHE_SET, `${KEY}:${'z'.repeat(10)}`);
		const updates: boolean[] = harness.published.map(([, message]: [string, string]): boolean => message.startsWith(`c-upd:${KEY}`));
		expect(updates.some((wasUpdate: boolean): boolean => wasUpdate)).toBe(true);
	});

	it('releases the topic when the last subscriber leaves or the socket closes', async () => {
		const { service, listening } = setup();
		const sentA: string[] = [];
		const sentB: string[] = [];
		const a = socket('a', sentA);
		const b = socket('b', sentB);

		await service.handle(a, CACHE_JOIN, KEY);
		await service.handle(b, CACHE_JOIN, KEY);

		await service.handle(a, CACHE_LEAVE, KEY);
		expect(listening.has(topic)).toBe(true);

		service.leaveAll(b);
		expect(listening.has(topic)).toBe(false);
	});

	it('counts subscribers and writers until they leave or the socket closes', async () => {
		const { service, listeners } = setup();
		const sentA: string[] = [];
		const sentB: string[] = [];
		const a = socket('a', sentA);
		const b = socket('b', sentB);

		await service.handle(a, CACHE_JOIN, KEY);
		await service.handle(a, CACHE_JOIN, KEY);
		await service.handle(b, CACHE_JOIN, KEY);
		sentB.length = 0;
		await openWriter(service, b, sentB);
		await service.handle(b, CACHE_WRITER_OPEN, KEY);

		// A repeat join or writer open counts once.
		expect(Object.fromEntries(listeners)).toEqual({ [`subscriber:${KEY}`]: 2, [`writer:${KEY}`]: 1 });

		await service.handle(a, CACHE_LEAVE, KEY);
		await service.handle(a, CACHE_LEAVE, KEY);
		expect(Object.fromEntries(listeners)).toEqual({ [`subscriber:${KEY}`]: 1, [`writer:${KEY}`]: 1 });

		service.leaveAll(b);
		expect(Object.fromEntries(listeners)).toEqual({});
	});
});
