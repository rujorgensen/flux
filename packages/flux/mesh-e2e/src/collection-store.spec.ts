/**
 * The collection apply script (ADR-0008) on a real Redis: every op that changes
 * the snapshot takes the next sequence number, and the stored bytes follow.
 */
import { CollectionStore } from '@flux/mesh';
import {
	type TCollectionName,
	type TElementId,
	type TNetworkId_S,
	hashElements,
} from '@flux/shared/types';
import { RedisClient } from 'bun';
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
} from 'bun:test';

const NETWORK: TNetworkId_S = 'collection-store' as TNetworkId_S;
const LIST: TCollectionName = 'todos' as TCollectionName;
const a: TElementId = 'a' as TElementId;
const b: TElementId = 'b' as TElementId;

describe('CollectionStore', () => {
	let client: RedisClient;
	let store: CollectionStore;

	beforeAll(() => {
		client = new RedisClient(globalThis['infrastructureRedisURL']!);
		store = new CollectionStore(client);
	});

	afterAll(() => {
		client.close();
	});

	it('applies ops in sequence and serves a snapshot that matches', async () => {
		expect(await store.read(NETWORK, LIST)).toEqual({ seq: 0, elements: [] });

		expect(await store.apply(NETWORK, LIST, 'i', a, 'V', '{"t":"x:y"}')).toEqual({ seq: 1, bytes: 13 });
		expect(await store.apply(NETWORK, LIST, 'i', b, 'k', '"two"')).toEqual({ seq: 2, bytes: 20 });
		// An update keeps the position and replaces the payload.
		expect(await store.apply(NETWORK, LIST, 'u', a, '', '1')).toEqual({ seq: 3, bytes: 10 });

		const snapshot = await store.read(NETWORK, LIST);
		expect(snapshot.seq).toBe(3);
		expect(snapshot.elements.sort((x, y) => x[0].localeCompare(y[0]))).toEqual([[a, 'V', '1'], [b, 'k', '"two"']]);
		expect(hashElements(snapshot.elements)).toBe(hashElements([[b, 'k', '"two"'], [a, 'V', '1']]));

		expect(await store.apply(NETWORK, LIST, 'd', a, '', '')).toEqual({ seq: 4, bytes: 7 });
		expect((await store.read(NETWORK, LIST)).elements).toEqual([[b, 'k', '"two"']]);
	});

	it('takes no sequence number for an update or delete of an absent element', async () => {
		const name: TCollectionName = 'empty' as TCollectionName;

		expect(await store.apply(NETWORK, name, 'u', a, '', '1')).toEqual({ seq: 0, bytes: 0 });
		expect(await store.apply(NETWORK, name, 'd', a, '', '')).toEqual({ seq: 0, bytes: 0 });
		expect(await store.apply(NETWORK, name, 'i', a, '', '1')).toEqual({ seq: 1, bytes: 2 });
	});
});
