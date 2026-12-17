import { describe, expect, it } from 'bun:test';
import {
	type TCollectionName,
	type TNetworkId_S,
	type TSnapshotElement,
	hashElements,
} from '@flux/shared/types';
import type { CacheUsageRedisService } from '@flux/mesh/store/redis/network-usage';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { GlobalChannelPubsub } from '../../routing/global-channel/global-channel-pubsub.class';
import type { CollectionStore } from './collection-store.class';
import { CollectionService, snapshotPages } from './collection.service';

const NETWORK: TNetworkId_S = 'network' as TNetworkId_S;
const LIST: TCollectionName = 'todos' as TCollectionName;
const topic: string = `networks/${NETWORK}/collection/${LIST}`;

interface IHarness {
	service: CollectionService;
	// The stored elements: id → [pos, payload]. The fake applies ops like the Lua script.
	elements: Map<string, [string, string]>;
	seq: number;
	authorize: () => unknown;
	authorizeCalls: number;
	published: [string, string][];
	listening: Set<string>;
	// Resolves the Redis listen; replace it to hold a listen open.
	listen: () => Promise<void>;
	storageLimitBytes: number | undefined;
	transferAllowed: boolean;
	storedBytes: Map<string, number>;
	// The open handles the Portal shows, per collection.
	handles: Map<string, number>;
}

function setup(
): IHarness {
	const harness: IHarness = {
		service: undefined as unknown as CollectionService,
		elements: new Map(),
		seq: 0,
		authorize: (): unknown => true,
		authorizeCalls: 0,
		published: [],
		listening: new Set(),
		listen: () => Promise.resolve(),
		handles: new Map(),
		storageLimitBytes: undefined,
		transferAllowed: true,
		storedBytes: new Map(),
	};

	const store = {
		apply: (_networkId: string, _name: string, code: string, id: string, pos: string, payload: string) => {
			const old: [string, string] | undefined = harness.elements.get(id);

			if ((code !== 'i') && !old) {
				return Promise.resolve({ seq: 0, bytes: 0 });
			}

			if (code === 'd') {
				harness.elements.delete(id);
			} else {
				harness.elements.set(id, [code === 'u' ? old![0] : pos, payload]);
			}

			harness.seq++;

			return Promise.resolve({ seq: harness.seq, bytes: harness.elements.size });
		},
		read: () =>
			Promise.resolve({
				seq: harness.seq,
				elements: [...harness.elements].map(([id, [pos, payload]]): TSnapshotElement => [id, pos, payload] as TSnapshotElement),
			}),
	} as unknown as CollectionStore;

	const pubsub = {
		listen: (channel: string) => {
			harness.listening.add(channel);

			return harness.listen();
		},
		unlisten: (channel: string) => {
			harness.listening.delete(channel);

			return Promise.resolve();
		},
		publish: (channel: string, message: string) => {
			harness.published.push([channel, message]);

			return Promise.resolve();
		},
	} as unknown as GlobalChannelPubsub;

	const usage = {
		readLimits: () => Promise.resolve({ cacheStorageBytes: harness.storageLimitBytes }),
		readStorageBytes: () => Promise.resolve([...harness.storedBytes.values()].reduce((sum: number, value: number): number => sum + value, 0)),
		transferAllows: () => Promise.resolve(harness.transferAllowed),
		applyWrite: (_networkId: string, key: string, bytes: number) => {
			harness.storedBytes.set(key, bytes);

			return Promise.resolve(bytes);
		},
		increaseWrittenBytes: () => Promise.resolve(),
	} as unknown as CacheUsageRedisService;

	harness.service = new CollectionService(
		store,
		pubsub,
		() => {
			harness.authorizeCalls++;

			return Promise.resolve(harness.authorize());
		},
		usage,
		(_ws: TConnectedClientSocket, _role: string, name: string, delta: number) => {
			harness.handles.set(name, (harness.handles.get(name) ?? 0) + delta);
		},
	);

	return harness;
}

function socket(
	sent: string[],
): TConnectedClientSocket {
	return {
		data: { id: 'a', networkId: NETWORK },
		send: (message: string) => sent.push(message),
		subscribe: (channel: string) => sent.push(`sub:${channel}`),
		unsubscribe: (channel: string) => sent.push(`unsub:${channel}`),
	} as unknown as TConnectedClientSocket;
}

describe('CollectionService', () => {
	it('opens: asks the Authority, subscribes, then sends the snapshot with its hash', async () => {
		const harness = setup();
		harness.elements.set('a', ['V', '"x"']);
		harness.seq = 7;
		const sent: string[] = [];

		await harness.service.handle(socket(sent), 'sc-open', LIST);

		const hash: string = hashElements([['a', 'V', '"x"'] as TSnapshotElement]);
		expect(sent).toEqual([`sub:${topic}`, `sc-snap:${LIST}:7:${hash}:[["a","V","\\"x\\""]]`]);
		expect([...harness.listening]).toEqual([topic]);
		expect(harness.authorizeCalls).toBe(1);
	});

	it('refuses an open the Authority refuses or fails, and subscribes nothing', async () => {
		const harness = setup();
		const sent: string[] = [];
		const ws = socket(sent);

		harness.authorize = (): unknown => false;
		await harness.service.handle(ws, 'sc-open', LIST);
		harness.authorize = (): unknown => {
			throw new Error('down');
		};
		await harness.service.handle(ws, 'sc-open', LIST);

		expect(sent).toEqual([`sc-err:sc-open:${LIST}:not-authorized`, `sc-err:sc-open:${LIST}:not-authorized`]);
		expect([...harness.listening]).toEqual([]);
	});

	it('refuses ops, reads and hash requests on a collection the socket has not opened', async () => {
		const harness = setup();
		const sent: string[] = [];
		const ws = socket(sent);

		await harness.service.handle(ws, 'sc-op', `${LIST}:i:a:V:1`);
		await harness.service.handle(ws, 'sc-read', LIST);
		await harness.service.handle(ws, 'sc-hash', LIST);

		expect(sent).toEqual([
			`sc-err:sc-op:${LIST}:not-open`,
			`sc-err:sc-read:${LIST}:not-open`,
			`sc-err:sc-hash:${LIST}:not-open`,
		]);
		expect(harness.elements.size).toBe(0);
	});

	it('applies an op and fans it out with its sequence number to every member', async () => {
		const harness = setup();
		const sent: string[] = [];
		const ws = socket(sent);
		await harness.service.handle(ws, 'sc-open', LIST);

		await harness.service.handle(ws, 'sc-op', `${LIST}:i:a:V:{"t":"a:b"}`);
		await harness.service.handle(ws, 'sc-op', `${LIST}:u:a::2`);
		await harness.service.handle(ws, 'sc-op', `${LIST}:d:a::`);

		expect(harness.published).toEqual([
			[topic, `sc-op:${LIST}:1:i:a:V:{"t":"a:b"}`],
			[topic, `sc-op:${LIST}:2:u:a::2`],
			[topic, `sc-op:${LIST}:3:d:a::`],
		]);
	});

	it('sends nothing for an op that changes nothing', async () => {
		const harness = setup();
		const ws = socket([]);
		await harness.service.handle(ws, 'sc-open', LIST);

		await harness.service.handle(ws, 'sc-op', `${LIST}:u:missing::1`);

		expect(harness.published).toEqual([]);
	});

	it('refuses an invalid envelope, and an op above the storage quota or transfer allowance', async () => {
		const harness = setup();
		const sent: string[] = [];
		const ws = socket(sent);
		await harness.service.handle(ws, 'sc-open', LIST);
		sent.length = 0;

		await harness.service.handle(ws, 'sc-op', `${LIST}:x:a:V:1`);
		await harness.service.handle(ws, 'sc-op', `${LIST}:i:#seq:V:1`);
		harness.storageLimitBytes = 3;
		await harness.service.handle(ws, 'sc-op', `${LIST}:i:a:V:1234`);
		harness.storageLimitBytes = undefined;
		harness.transferAllowed = false;
		await harness.service.handle(ws, 'sc-op', `${LIST}:i:a:V:1`);

		expect(sent).toEqual([
			`sc-err:sc-op:${LIST}:invalid-op`,
			`sc-err:sc-op:${LIST}:invalid-op`,
			`sc-err:sc-op:${LIST}:quota-exceeded:a`,
			`sc-err:sc-op:${LIST}:quota-exceeded:a`,
		]);
		expect(harness.published).toEqual([]);
	});

	it('applies a delete above the limits, so a network can get back under them', async () => {
		const harness = setup();
		const ws = socket([]);
		await harness.service.handle(ws, 'sc-open', LIST);
		await harness.service.handle(ws, 'sc-op', `${LIST}:i:a:V:1`);
		harness.transferAllowed = false;
		harness.storageLimitBytes = 0;

		await harness.service.handle(ws, 'sc-op', `${LIST}:d:a::`);

		expect(harness.elements.size).toBe(0);
		expect(harness.published.at(-1)).toEqual([topic, `sc-op:${LIST}:2:d:a::`]);
	});

	it('releases the topic when the socket closes while the open waits for the Redis listen', async () => {
		const harness = setup();
		let listened: () => void = (): void => undefined;
		harness.listen = () =>
			new Promise((resolve: () => void): void => {
				listened = resolve;
			});
		const sent: string[] = [];
		const ws = socket(sent);

		const opening: Promise<void> = harness.service.handle(ws, 'sc-open', LIST);
		await Bun.sleep(0);
		harness.service.leaveAll(ws);
		listened();
		await opening;

		expect([...harness.listening]).toEqual([]);
		expect(sent.filter((m: string) => m.startsWith('sc-snap'))).toEqual([]);
	});

	it('tells the member when the snapshot is too large to send', async () => {
		const harness = setup();
		const ws = socket([]);
		const sent: string[] = [];
		(ws as unknown as { send: (m: string) => number; }).send = (message: string): number => {
			sent.push(message);

			return message.startsWith('sc-snap') ? 0 : message.length;
		};

		await harness.service.handle(ws, 'sc-open', LIST);

		expect(sent.at(-1)).toBe(`sc-err:sc-read:${LIST}:snapshot-too-large`);
	});

	it('sends a big snapshot in pages, and waits for the drain when the buffer is full', async () => {
		const harness = setup();
		const big: string = 'x'.repeat(700 * 1024);
		harness.elements.set('a', ['A', big]);
		harness.elements.set('b', ['B', big]);
		const ws = socket([]);
		const sent: string[] = [];
		(ws as unknown as { send: (m: string) => number; }).send = (message: string): number => {
			sent.push(message);

			return -1;
		};

		const opening: Promise<void> = harness.service.handle(ws, 'sc-open', LIST);
		await Bun.sleep(10);
		expect(sent.map((m: string) => m.split(':')[4])).toEqual(['+']);

		ws.data.drained?.();
		await opening;

		expect(sent.length).toBe(2);
		expect(sent[1]!.split(':')[4]!.startsWith('[')).toBe(true);
	});

	it('answers a hash request with the sequence number and the snapshot hash', async () => {
		const harness = setup();
		const sent: string[] = [];
		const ws = socket(sent);
		await harness.service.handle(ws, 'sc-open', LIST);
		await harness.service.handle(ws, 'sc-op', `${LIST}:i:a:V:1`);
		sent.length = 0;

		await harness.service.handle(ws, 'sc-hash', LIST);

		expect(sent).toEqual([`sc-hash:${LIST}:1:${hashElements([['a', 'V', '1'] as TSnapshotElement])}`]);
	});

	it('releases the topic on close and when the socket closes, and not on a closed socket\'s late open', async () => {
		const harness = setup();
		const ws = socket([]);
		await harness.service.handle(ws, 'sc-open', LIST);
		await harness.service.handle(ws, 'sc-close', LIST);
		expect([...harness.listening]).toEqual([]);

		await harness.service.handle(ws, 'sc-open', LIST);
		harness.service.leaveAll(ws);
		expect([...harness.listening]).toEqual([]);

		await harness.service.handle(ws, 'sc-open', LIST);
		expect([...harness.listening]).toEqual([]);
	});

	it('counts an open handle until close, and ignores a close of a collection that is not open', async () => {
		const harness = setup();
		const a = socket([]);
		const b = socket([]);

		await harness.service.handle(a, 'sc-open', LIST);
		await harness.service.handle(a, 'sc-open', LIST);
		await harness.service.handle(b, 'sc-open', LIST);
		expect(harness.handles.get(LIST)).toBe(2);

		// A stray close must not take the other socket's topic or count away.
		await harness.service.handle(socket([]), 'sc-close', LIST);
		expect(harness.handles.get(LIST)).toBe(2);
		expect([...harness.listening]).toEqual([topic]);

		await harness.service.handle(a, 'sc-close', LIST);
		harness.service.leaveAll(b);
		expect(harness.handles.get(LIST)).toBe(0);
		expect([...harness.listening]).toEqual([]);
	});
});

describe('snapshotPages', () => {
	it('splits a big snapshot into pages of about 1 MB, and keeps every element whole', () => {
		const big: string = 'x'.repeat(600 * 1024);
		const elements: TSnapshotElement[] = [['a', 'A', big], ['b', 'B', big], ['c', 'C', '1']];

		const pages: string[] = snapshotPages(elements);

		expect(pages.length).toBe(2);
		expect(pages.flatMap((page: string) => JSON.parse(page) as TSnapshotElement[])).toEqual(elements);
		expect(pages.every((page: string) => Buffer.byteLength(page) <= (1024 * 1024) + 2)).toBe(true);
	});

	it('sends an empty snapshot as one empty page', () => {
		expect(snapshotPages([])).toEqual(['[]']);
	});
});
