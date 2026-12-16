import { describe, expect, it } from 'bun:test';
import { BROADCAST_LIST_ALL, type TAddress, type TBroadcastName, type TBroadcastOperation, type TBroadcastRole, type TNetworkId_S, type TProcessAddress } from '@flux/shared/types';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { GlobalChannelPubsub } from '../../routing/global-channel/global-channel-pubsub.class';
import type { BroadcastRepository, IProcessMember } from './broadcast.repository';
import { BroadcastService } from './broadcast.service';

const NETWORK: TNetworkId_S = 'network' as TNetworkId_S;
const PROCESS: TProcessAddress = 'machine/1' as TProcessAddress;

interface IHarness {
	service: BroadcastService;
	calls: string[];
	// Process Members in "Redis".
	members: IProcessMember[];
	connected: Set<string>;
	// Names whose receiver removal fails.
	failingRemovals: Set<string>;
	// Resolves the Authority answer held for a name.
	held: Map<string, (role: TBroadcastRole) => void>;
}

function setup(): IHarness {
	const calls: string[] = [];
	const members: IProcessMember[] = [];
	const connected: Set<string> = new Set();
	const failingRemovals: Set<string> = new Set();
	const held: Map<string, (role: TBroadcastRole) => void> = new Map();

	const repository = {
		trackMember: (member: IProcessMember) => {
			members.push(member);

			return Promise.resolve();
		},
		untrackMember: (member: IProcessMember) => {
			const index: number = members.findIndex((m) => (m.address === member.address) && (m.name === member.name));
			if (index !== -1) {
				members.splice(index, 1);
			}

			return Promise.resolve();
		},
		readProcessMembers: () => Promise.resolve([...members]),
		// No limits (FLUX-29); the limits are tested in the mesh e2e.
		readLimits: () => Promise.resolve({}),
		addReceiver: () => Promise.resolve('offline'),
		removeReceiver: (_networkId: string, name: string, address: string) => {
			calls.push(`remove ${name} ${address}`);

			// Takes a moment, as Redis does.
			return Bun.sleep(5).then(() => {
				if (failingRemovals.has(name)) {
					throw new Error('Redis down');
				}
			});
		},
		claimSeat: () => Promise.resolve({ previousHolder: undefined }),
		releaseSeat: () => Promise.resolve(true),
		create: () => Promise.resolve(),
		delete: () => Promise.resolve(true),
		// The Broadcasts that 'b-list' returns.
		readAll: () =>
			Promise.resolve([
				{ name: 'cam', createdAt: '2026-12-01T00:00:00.000Z', broadcaster: 'machine/1/a' as TAddress, receivers: 2 },
				{ name: 'old-cam', createdAt: undefined, broadcaster: undefined, receivers: 0 },
			]),
	} as unknown as BroadcastRepository;

	// The network-wide Broadcast events (`+/networks/{id}/broadcast-state`).
	const networkEvents: string[] = [];

	const pubsub = {
		listen: (topic: string) => {
			calls.push(`listen ${topic}`);

			return Promise.resolve();
		},
		unlisten: (topic: string) => {
			calls.push(`unlisten ${topic}`);

			return Promise.resolve();
		},
		publish: () => Promise.resolve(),
	} as unknown as GlobalChannelPubsub;

	const service: BroadcastService = new BroadcastService(
		repository,
		pubsub,
		{
			publishGlobal: (_networkId: string, _channel: string, message: string) => {
				networkEvents.push(message);

				return Promise.resolve(1);
			},
		} as unknown as import('../../routing/redis/redis-connection.class').RedisConnection,
		(_ws: TConnectedClientSocket, name: TBroadcastName) =>
			name.startsWith('slow')
				? new Promise<TBroadcastRole>((resolve) => held.set(name, resolve))
				: Promise.resolve('receiver'),
		(address: TAddress) => connected.has(address),
		Promise.resolve(undefined),
	);

	return { service, calls, members, connected, failingRemovals, held, networkEvents };
}

/** A socket that records what it is sent in `sent`. */
function socket(
	id: string,
	sent: string[] = [],
): TConnectedClientSocket {
	return {
		readyState: 1,
		data: { id, networkId: NETWORK, address: `${PROCESS}/${id}`, broadcasts: new Map(), isAuthority: false },
		send: (message: string) => sent.push(message),
		subscribe: () => undefined,
		unsubscribe: () => undefined,
		close: () => undefined,
	} as unknown as TConnectedClientSocket;
}

const op = (name: string): TBroadcastOperation => name as TBroadcastOperation;
const topic: string = `networks/${NETWORK}/broadcasts/cam`;

describe('BroadcastService', () => {
	it('runs joins of different Broadcasts in parallel, so a slow Authority answer delays no other', async () => {
		const { service, held } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);

		const slow: Promise<void> = service.handle(ws, op('b-join'), 'slow-cam');
		await service.handle(ws, op('b-join'), 'cam');

		expect(sent).toEqual(['b-ok:b-join:cam:receiver:offline']);

		held.get('slow-cam')?.('receiver');
		await slow;
		expect(sent).toEqual(['b-ok:b-join:cam:receiver:offline', 'b-ok:b-join:slow-cam:receiver:offline']);
	});

	it('runs a leave after the join of the same Broadcast', async () => {
		const { service, held } = setup();
		const sent: string[] = [];
		const ws = socket('a', sent);

		const join: Promise<void> = service.handle(ws, op('b-join'), 'slow-cam');
		const leave: Promise<void> = service.handle(ws, op('b-leave'), 'slow-cam');
		// The join asks the Authority after a tick; the leave waits for it.
		await Bun.sleep(0);
		expect(sent).toEqual([]);
		held.get('slow-cam')?.('receiver');
		await Promise.all([join, leave]);

		expect(sent).toEqual(['b-ok:b-join:slow-cam:receiver:offline', 'b-ok:b-leave:slow-cam']);
	});

	it('ends the Redis subscription of a Broadcast with its last local Member', async () => {
		const { service, calls } = setup();
		const a = socket('a');
		const b = socket('b');

		await service.handle(a, op('b-join'), 'cam');
		await service.handle(b, op('b-join'), 'cam');
		await service.handle(a, op('b-leave'), 'cam');
		expect(calls.filter((call) => call.startsWith('unlisten'))).toEqual([]);

		await service.leaveAll(b);
		expect(calls.filter((call) => call.startsWith('unlisten'))).toEqual([`unlisten ${topic}`]);
	});

	it('keeps the subscription when a Member joins again', async () => {
		const { service, calls } = setup();
		const a = socket('a');

		await service.handle(a, op('b-join'), 'cam');
		await service.handle(a, op('b-join'), 'cam');
		await service.handle(a, op('b-leave'), 'cam');

		expect(calls.filter((call) => call.includes('listen'))).toEqual([`listen ${topic}`, `listen ${topic}`, `unlisten ${topic}`]);
	});

	it('waits in drain for the releases of closed sockets', async () => {
		const { service, members } = setup();
		const a = socket('a');
		await service.handle(a, op('b-join'), 'cam');

		void service.leaveAll(a);
		await service.drain();

		expect(members).toEqual([]);
	});

	describe('entries of sockets that are gone', () => {
		it('frees only the entries whose socket is not connected', async () => {
			const { service, calls, members, connected } = setup();
			await service.handle(socket('live'), op('b-join'), 'cam');
			await service.handle(socket('gone'), op('b-join'), 'cam');
			connected.add(`${PROCESS}/live`);

			await service.releaseStaleMembers(PROCESS);

			expect(calls.filter((call) => call.startsWith('remove'))).toEqual([`remove cam ${PROCESS}/gone`]);
			expect(members.map((member) => member.address)).toEqual([`${PROCESS}/live` as TAddress]);
		});

		it('keeps an entry that could not be freed, and throws so the cleanup tries again', async () => {
			const { service, members, failingRemovals } = setup();
			await service.handle(socket('a'), op('b-join'), 'cam');
			await service.handle(socket('a'), op('b-join'), 'other');
			failingRemovals.add('cam');

			expect(await service.releaseProcess(PROCESS).then(() => 'resolved', (error: Error) => error.message))
				.toBe(`Could not free 1 Broadcast entries of '${PROCESS}'`);
			expect(members.map((member) => member.name)).toEqual(['cam' as TBroadcastName]);
		});
	});

	describe('b-list (FLUX-51)', () => {
		it('answers an Authority with every Broadcast, live or not', async () => {
			const { service } = setup();
			const sent: string[] = [];
			const ws: TConnectedClientSocket = socket('authority', sent);

			ws.data.isAuthority = true;

			await service.handle(ws, op('b-list'), BROADCAST_LIST_ALL);

			// A Broadcast from before the Mesh stored the creation time has no 'createdAt'.
			expect(sent).toEqual([
				'b-ok:b-list:*:'
				+ '[{"name":"cam","live":true,"receivers":2,"createdAt":"2026-12-01T00:00:00.000Z"},'
				+ '{"name":"old-cam","live":false,"receivers":0}]',
			]);
		});

		it('closes the socket of an Agent that asks for the list', async () => {
			const { service } = setup();
			const closed: number[] = [];
			const ws: TConnectedClientSocket = socket('agent', []);

			(ws as unknown as { close: (code: number) => void; }).close = (code: number): void => {
				closed.push(code);
			};

			await service.handle(ws, op('b-list'), BROADCAST_LIST_ALL);

			expect(closed).toEqual([4000]);
		});

		it('tells the Portal\'s live updates of every state change, one event per network', async () => {
			const { service, networkEvents } = setup();
			const ws: TConnectedClientSocket = socket('authority', []);

			ws.data.isAuthority = true;

			await service.handle(ws, op('b-create'), 'cam');
			expect(networkEvents).toEqual(['b-state:cam:created']);

			await service.handle(ws, op('b-delete'), 'cam');
			expect(networkEvents).toEqual(['b-state:cam:created', 'b-state:cam:deleted']);
		});

		it('refuses a list that names a Broadcast', async () => {
			const { service } = setup();
			const sent: string[] = [];
			const ws: TConnectedClientSocket = socket('authority', sent);

			ws.data.isAuthority = true;

			await service.handle(ws, op('b-list'), 'cam');

			expect(sent).toEqual(['b-err:b-list:cam:Invalid Broadcast name']);
		});
	});
});
