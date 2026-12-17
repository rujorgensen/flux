/**
 * Synchronized collections (ADR-0008) on two Mesh Processes: two Agents write
 * one list at the same time and both end with the same list; a late member reads
 * it at once; the Authority can refuse an open.
 */
import { FluxAuthority } from '@persistica/flux-authority';
import {
	type FluxAgentNetworkConnection,
	type FluxSynchronizedList,
	type FluxSynchronizedObject,
	FluxAgent,
	defineSynchronizedList,
	defineSynchronizedObject,
} from '@persistica/flux-agent';
import { Type } from '@sinclair/typebox';
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
} from 'bun:test';
import type { Subprocess } from 'bun';
import {
	generateRandomSafePort,
	seedNetworkTokens,
} from '@flux/mesh/test/setup/infrastructure';
import { waitFor } from './reconnect-helpers';
import { spawnMesh } from './fixtures/spawn-mesh';

const NETWORK_ID: string = 'synchronized-collections';
const NETWORK_ACCESS_TOKEN: string = 'synchronized-collections-network-access-token';

const todos = defineSynchronizedList('todos', Type.Object({ title: Type.String() }));
const settings = defineSynchronizedObject('settings', Type.Number());
const secret = defineSynchronizedList('secret', Type.String());
const big = defineSynchronizedList('big', Type.String());

describe('Synchronized collections across Processes', () => {
	const ports: number[] = [generateRandomSafePort(), generateRandomSafePort()];
	const meshes: Subprocess[] = [];
	const agents: FluxAgent[] = [];
	let fluxAuthority: FluxAuthority;

	const connect = async (
		identification: string,
		processIndex: number,
	): Promise<FluxAgentNetworkConnection> => {
		const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${ports[processIndex]}` });
		agents.push(agent);

		return agent.connect(identification);
	};

	beforeAll(async () => {
		const redisURL: string = globalThis['infrastructureRedisURL']!;

		process.env.FLUX_MESH_REDIS_URL = redisURL;
		await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

		for (const port of ports) {
			meshes.push(await spawnMesh(port, undefined));
		}

		fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${ports[0]}` });
		await fluxAuthority.registerAuthority({
			networkAccessToken: NETWORK_ACCESS_TOKEN,
			authorizeAgentConnection: (identification: string): Promise<string> => Promise.resolve(identification),
			authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
			// Only the admin opens 'secret'; every Agent opens the rest.
			authorizeCollection: (name: string, identification: string): Promise<boolean> =>
				Promise.resolve((name !== 'secret') || (identification === 'admin')),
		});
	}, 30_000);

	afterEach(() => {
		for (const agent of agents.splice(0)) {
			agent.disconnect();
		}
	});

	afterAll(async () => {
		fluxAuthority.disconnect();

		for (const mesh of meshes) {
			mesh.kill('SIGTERM');
			await mesh.exited;
		}
	});

	it('lets two Agents on two Processes write one list at once, and both end with the same list', async () => {
		const alice: FluxSynchronizedList<{ title: string; }> = await (await connect('alice', 0)).synchronizedList(todos);
		const bob: FluxSynchronizedList<{ title: string; }> = await (await connect('bob', 1)).synchronizedList(todos);

		for (let i: number = 0; i < 20; i++) {
			alice.push({ title: `a${i}` });
			bob.push({ title: `b${i}` });
		}

		bob.updateAt(0, { title: 'b-first' });

		const titles = (list: FluxSynchronizedList<{ title: string; }>): string => list.items.map((item) => item.title).join(',');

		await waitFor(() => (alice.items.length === 40) && (titles(alice) === titles(bob)), 10_000, 'both lists converge');

		// Each Agent's own pushes keep their order.
		const aliceOwn: string[] = alice.items.map((item) => item.title).filter((title) => title.startsWith('a'));
		expect(aliceOwn).toEqual(Array.from({ length: 20 }, (_, i) => `a${i}`));

		// A late member reads the list at once.
		const late: FluxSynchronizedList<{ title: string; }> = await (await connect('carol', 0)).synchronizedList(todos);
		expect(titles(late)).toBe(titles(alice));
	});

	it('sets and deletes properties of an object across Processes', async () => {
		const alice: FluxSynchronizedObject<number> = await (await connect('alice', 0)).synchronizedObject(settings);
		const bob: FluxSynchronizedObject<number> = await (await connect('bob', 1)).synchronizedObject(settings);

		alice.set('volume', 7);
		bob.set('speed', 2);
		await waitFor(() => (alice.properties['speed'] === 2) && (bob.properties['volume'] === 7), 5_000, 'both properties arrive');

		alice.delete('speed');
		await waitFor(() => !('speed' in bob.properties), 5_000, 'the delete arrives');
		expect(bob.properties).toEqual({ volume: 7 });
	});

	it('sends a list above 1 MB to a late member in pages (FLUX-73)', async () => {
		const writer: FluxSynchronizedList<string> = await (await connect('dave', 0)).synchronizedList(big);
		// A writer shows its own writes at once; another member sees only what the Mesh applied.
		const observer: FluxSynchronizedList<string> = await (await connect('frank', 1)).synchronizedList(big);
		const element: string = 'x'.repeat(700 * 1024);

		for (let i: number = 0; i < 3; i++) {
			writer.push(`${i}${element}`);
		}

		await waitFor(() => observer.items.length === 3, 10_000, 'the Mesh applied the writes');

		const late: FluxSynchronizedList<string> = await (await connect('erin', 1)).synchronizedList(big);
		expect(late.items.map((item: string) => item.length)).toEqual([element.length + 1, element.length + 1, element.length + 1]);
		expect(late.items.map((item: string) => item[0])).toEqual(['0', '1', '2']);
	});

	it('refuses an open the Authority does not allow', async () => {
		const viewer: FluxAgentNetworkConnection = await connect('viewer', 1);
		const admin: FluxAgentNetworkConnection = await connect('admin', 0);

		const refused: string = await viewer.synchronizedList(secret).then(() => 'resolved', (error: Error) => error.message);
		expect(refused).toBe('not-authorized');
		expect((await admin.synchronizedList(secret)).items).toEqual([]);
	});
});
