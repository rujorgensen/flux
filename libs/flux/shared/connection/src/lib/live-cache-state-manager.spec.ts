import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { LiveCacheStateManager } from './live-cache-state-manager';
import { defineLiveCache, type ILiveCacheContract } from './live-cache-contract';
import type { FluxLiveCache } from './flux-live-cache.class';

const sensorContract = defineLiveCache(
	'sensor' as const,
	Type.Object({ celsius: Type.Number() }),
);

/** A send that records, and can answer like the Mesh. */
function setup(): {
	manager: LiveCacheStateManager;
	sent: string[];
	send: (message: string) => void;
} {
	const sent: string[] = [];
	const manager: LiveCacheStateManager = new LiveCacheStateManager(
		() => (message: string): void => {
			sent.push(message);
		},
	);

	return {
		manager,
		sent,
		send: (message: string): void => {
			const firstColon: number = message.indexOf(':');

			switch (message.slice(0, firstColon)) {
				case 'c-cur': {
					manager.onCurrent(message.slice(firstColon + 1));
					break;
				}
				case 'c-upd': {
					manager.onUpdate(message.slice(firstColon + 1));
					break;
				}
				case 'c-gone': {
					manager.onGone(message.slice(firstColon + 1));
					break;
				}
				case 'c-err': {
					manager.onError(message.slice(firstColon + 1));
					break;
				}
				default: {
					// A client request: recorded only.
				}
			}
		},
	};
}

/** Joins and answers like the Mesh: with the stored payload, or absent. */
async function joined<TValue>(
	contract: ILiveCacheContract<'sensor', TValue>,
	payload: string | undefined,
): Promise<{ handle: FluxLiveCache<TValue>; sent: string[]; send: (message: string) => void; manager: LiveCacheStateManager; }> {
	const { manager, sent, send } = setup();
	const joining: Promise<FluxLiveCache<TValue>> = manager.join(contract);

	if (payload === undefined) {
		send('c-cur:sensor');
	} else {
		send(`c-cur:sensor:${payload}`);
	}

	return { handle: await joining, sent, send, manager };
}

describe('LiveCacheStateManager', () => {
	it('joins, answers with the current value, and delivers later updates', async () => {
		const { handle, send } = await joined(sensorContract, '{"celsius":21.4}');
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		expect(seen).toEqual([21.4]);
		send('c-upd:sensor:{"celsius":22.5}');
		expect(seen).toEqual([21.4, 22.5]);
	});

	it('answers a join on an absent key with undefined', async () => {
		const { handle } = await joined(sensorContract, undefined);
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		expect(seen).toEqual([undefined]);
	});

	it('feeds the own set into the stream and sends the wire message', async () => {
		const { handle, sent } = await joined(sensorContract, undefined);
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		handle.set({ celsius: 30 });
		expect(sent).toContain('c-set:sensor:{"celsius":30}');
		expect(seen).toEqual([undefined, 30]);
	});

	it('answers delete with undefined and sends the wire message', async () => {
		const { handle, sent } = await joined(sensorContract, '{"celsius":21.4}');
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		handle.delete();
		expect(sent).toContain('c-del:sensor');
		expect(seen).toEqual([21.4, undefined]);
	});

	it('reports a schema mismatch loud and stays alive', async () => {
		const { handle, send } = await joined(sensorContract, undefined);
		const errors: string[] = [];
		const seen: (number | undefined)[] = [];
		handle.onError((error) => errors.push(error.message));
		handle.value((v) => seen.push(v?.celsius));

		// A new writer's shape this build does not accept.
		send('c-upd:sensor:{"celsius":"warm"}');
		expect(errors.length).toBe(1);
		expect(errors[0]).toContain('does not match the schema');

		// The stream stays alive: the next fitting value still arrives.
		send('c-upd:sensor:{"celsius":18}');
		expect(seen).toEqual([undefined, 18]);
	});

	it('reports a payload the codec cannot read, with the raw payload', async () => {
		const { handle, send } = await joined(sensorContract, undefined);
		const errors: string[] = [];
		handle.onError((error) => errors.push(error.message));

		send('c-upd:sensor:{broken');
		expect(errors.length).toBe(1);
		expect(errors[0]).toContain('could not be decoded');
	});

	it('rejects the join when the Mesh answers c-err', async () => {
		const { manager, send } = setup();
		const joining: Promise<FluxLiveCache<unknown>> = manager.join(sensorContract);

		send('c-err:c-join:sensor:not-authorized');

		await joining.then(
			(): void => {
				throw new Error('The join should have rejected');
			},
			(error: unknown): void => {
				expect((error as Error).message).toBe('not-authorized');
			},
		);
	});

	it('delivers c-gone as undefined', async () => {
		const { handle, send } = await joined(sensorContract, '{"celsius":21.4}');
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		send('c-gone:sensor');
		expect(seen).toEqual([21.4, undefined]);
	});

	it('hands the current value to a listener that registers late', async () => {
		const { handle } = await joined(sensorContract, '{"celsius":21.4}');
		const seen: (number | undefined)[] = [];

		handle.value((v) => seen.push(v?.celsius));
		expect(seen).toEqual([21.4]);
	});

	it('gives a second join the same handle without a second wire request', async () => {
		const { manager, send, sent } = setup();
		const first: Promise<FluxLiveCache<unknown>> = manager.join(sensorContract);
		const second: Promise<FluxLiveCache<unknown>> = manager.join(sensorContract);
		send('c-cur:sensor:{"celsius":1}');

		const a: FluxLiveCache<unknown> = await first;
		const b: FluxLiveCache<unknown> = await second;

		expect(a).toBe(b);
		expect(sent.filter((m) => m === 'c-join:sensor').length).toBe(1);
	});

	it('rejoins on a new socket and refreshes the stream', async () => {
		const { handle, manager, sent, send } = await joined(sensorContract, '{"celsius":21.4}');
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		manager.rejoin();
		expect(sent).toContain('c-join:sensor');

		send('c-cur:sensor:{"celsius":99}');
		expect(seen).toEqual([21.4, 99]);
	});
});
