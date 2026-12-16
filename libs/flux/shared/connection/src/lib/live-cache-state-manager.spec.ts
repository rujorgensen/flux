import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { LiveCacheStateManager } from './live-cache-state-manager';
import { defineLiveCache, type ILiveCacheContract } from './live-cache-contract';
import type { FluxCacheSubscriber } from './flux-cache-subscriber.class';
import type { FluxCacheWriter } from './flux-cache-writer.class';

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
				case 'c-wok': {
					manager.onWriterOk(message.slice(firstColon + 1));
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
): Promise<{ handle: FluxCacheSubscriber<TValue>; sent: string[]; send: (message: string) => void; manager: LiveCacheStateManager; }> {
	const { manager, sent, send } = setup();
	const joining: Promise<FluxCacheSubscriber<TValue>> = manager.subscribe(contract);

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

	it('opens a writer on c-wok, and sends set and delete', async () => {
		const { manager, sent, send } = setup();
		const opening: Promise<FluxCacheWriter<{ celsius: number; }>> = manager.openWriter(sensorContract);
		expect(sent).toEqual(['c-wr:sensor']);

		send('c-wok:sensor');
		const writer: FluxCacheWriter<{ celsius: number; }> = await opening;

		writer.set({ celsius: 30 });
		writer.delete();
		expect(sent).toEqual(['c-wr:sensor', 'c-set:sensor:{"celsius":30}', 'c-del:sensor']);
	});

	it('rejects the writer open when the Authority refuses', async () => {
		const { manager, send } = setup();
		const opening: Promise<FluxCacheWriter<unknown>> = manager.openWriter(sensorContract);

		send('c-err:c-wr:sensor:not-authorized');

		await opening.then(
			(): void => {
				throw new Error('The writer open should have rejected');
			},
			(error: unknown): void => {
				expect((error as Error).message).toBe('not-authorized');
			},
		);
	});

	it('throws at once on a bad shape and sends nothing', async () => {
		const { manager, sent, send } = setup();
		const opening: Promise<FluxCacheWriter<{ celsius: number; }>> = manager.openWriter(sensorContract);
		send('c-wok:sensor');
		const writer: FluxCacheWriter<{ celsius: number; }> = await opening;

		expect(() => writer.set({ celsius: 'warm' } as unknown as { celsius: number; })).toThrow();
		expect(sent).toEqual(['c-wr:sensor']);
	});

	it('reports a refused set on the writer', async () => {
		const { manager, send } = setup();
		const opening: Promise<FluxCacheWriter<{ celsius: number; }>> = manager.openWriter(sensorContract);
		send('c-wok:sensor');
		const writer: FluxCacheWriter<{ celsius: number; }> = await opening;
		const errors: string[] = [];
		writer.onError((error) => errors.push(error.message));

		send('c-err:c-set:sensor:quota-exceeded');
		expect(errors).toEqual(['quota-exceeded']);
	});

	it('feeds a write into the subscriber of the same connection', async () => {
		const { handle, manager, send } = await joined(sensorContract, '{"celsius":21.4}');
		const seen: (number | undefined)[] = [];
		handle.value((v) => seen.push(v?.celsius));

		const opening: Promise<FluxCacheWriter<{ celsius: number; }>> = manager.openWriter(sensorContract);
		send('c-wok:sensor');
		const writer: FluxCacheWriter<{ celsius: number; }> = await opening;

		writer.set({ celsius: 30 });
		writer.delete();
		expect(seen).toEqual([21.4, 30, undefined]);
	});

	it('opens the writer again on a new socket, and reports a refusal on it', async () => {
		const { manager, sent, send } = setup();
		const opening: Promise<FluxCacheWriter<unknown>> = manager.openWriter(sensorContract);
		send('c-wok:sensor');
		const writer: FluxCacheWriter<unknown> = await opening;
		const errors: string[] = [];
		writer.onError((error) => errors.push(error.message));

		sent.length = 0;
		manager.rejoin();
		expect(sent).toEqual(['c-wr:sensor']);

		send('c-err:c-wr:sensor:not-authorized');
		expect(errors).toEqual(['not-authorized']);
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
		const joining: Promise<FluxCacheSubscriber<unknown>> = manager.subscribe(sensorContract);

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
		const first: Promise<FluxCacheSubscriber<unknown>> = manager.subscribe(sensorContract);
		const second: Promise<FluxCacheSubscriber<unknown>> = manager.subscribe(sensorContract);
		send('c-cur:sensor:{"celsius":1}');

		const a: FluxCacheSubscriber<unknown> = await first;
		const b: FluxCacheSubscriber<unknown> = await second;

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

	it('reports a refused rejoin on the subscriber', async () => {
		const { handle, manager, send } = await joined(sensorContract, '{"celsius":21.4}');
		const errors: string[] = [];
		handle.onError((error) => errors.push(error.message));

		manager.rejoin();
		send('c-err:c-join:sensor:not-authorized');

		expect(errors).toEqual(['not-authorized']);
	});

	it('joins again after a refused rejoin, instead of handing back the dead handle', async () => {
		const { manager, sent, send } = await joined(sensorContract, '{"celsius":21.4}');

		manager.rejoin();
		send('c-err:c-join:sensor:not-authorized');

		sent.length = 0;
		const retry: Promise<FluxCacheSubscriber<unknown>> = manager.subscribe(sensorContract);
		expect(sent).toEqual(['c-join:sensor']);
		send('c-cur:sensor:{"celsius":5}');
		await retry;
	});
});
