/**
 * Live Cache roles (ADR-0007, FLUX-63, FLUX-66) on two Mesh Processes: only an
 * Agent the Authority approves opens a Cache Subscriber or a Cache Writer. A
 * probe writes its own key; a viewer on another Process reads it, is refused
 * on a key it may not read, and is refused as a writer.
 */
import {
	FluxAuthority,
} from '@persistica/flux-authority';
import {
	type FluxAgentNetworkConnection,
	type FluxCacheSubscriber,
	type FluxCacheWriter,
	FluxAgent,
	defineLiveCache,
} from '@persistica/flux-agent';
import { Type } from '@sinclair/typebox';
import {
	describe,
	it,
	beforeAll,
	afterAll,
	afterEach,
	expect,
} from 'bun:test';
import type { Subprocess } from 'bun';
import {
	generateRandomSafePort,
	seedNetworkTokens,
} from '@flux/mesh/test/setup/infrastructure';
import { waitFor } from './reconnect-helpers';
import { spawnMesh } from './fixtures/spawn-mesh';

/** The rejection message, or 'resolved' if the promise resolved. */
const rejectionOf = (
	promise: Promise<unknown>,
): Promise<string> => promise.then((): string => 'resolved', (error: Error): string => error.message);

const NETWORK_ID: string = 'live-cache-roles';
const NETWORK_ACCESS_TOKEN: string = 'live-cache-roles-network-access-token';

type TReading = { oxygen: number; };

const probeReading = (
	probeId: string,
) => defineLiveCache(`probe-${probeId}`, Type.Object({ oxygen: Type.Number() }));

describe('Live Cache roles across Processes', () => {
	const ports: number[] = [generateRandomSafePort(), generateRandomSafePort()];
	const meshes: Subprocess[] = [];
	const agents: FluxAgent[] = [];
	let fluxAuthority: FluxAuthority;

	/** Connects an Agent to Process `processIndex`. Its identification is its role. */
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
			// A viewer reads only probe-17; a probe reads its own key.
			authorizeCacheSubscriber: (keyName: string, identification: string): Promise<boolean> =>
				Promise.resolve((keyName === identification) || ((identification === 'viewer') && (keyName === 'probe-17'))),
			// A probe writes only its own key; nobody else writes.
			authorizeCacheWriter: (keyName: string, identification: string): Promise<boolean> =>
				Promise.resolve(identification.startsWith('probe-') && (keyName === identification)),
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

	it('lets an approved probe write, and a viewer on another Process read', async () => {
		const probe: FluxAgentNetworkConnection = await connect('probe-17', 0);
		const viewer: FluxAgentNetworkConnection = await connect('viewer', 1);

		const reader: FluxCacheSubscriber<TReading> = await viewer.cacheSubscriber(probeReading('17'));
		const seen: (number | undefined)[] = [];
		reader.value((reading: TReading | undefined) => seen.push(reading?.oxygen));

		const writer: FluxCacheWriter<TReading> = await probe.cacheWriter(probeReading('17'));
		writer.set({ oxygen: 8.2 });

		await waitFor(() => seen.includes(8.2), 5_000, 'the viewer reads the probe value');

		// A subscriber that joins later gets the stored value at once.
		const late: FluxAgentNetworkConnection = await connect('viewer', 0);
		const lateReader: FluxCacheSubscriber<TReading> = await late.cacheSubscriber(probeReading('17'));
		const lateSeen: (number | undefined)[] = [];
		lateReader.value((reading: TReading | undefined) => lateSeen.push(reading?.oxygen));
		expect(lateSeen).toEqual([8.2]);

		writer.delete();
		await waitFor(() => (seen.length > 2) && (seen.at(-1) === undefined), 5_000, 'the viewer reads the delete');
	});

	it('refuses a viewer on a key the Authority does not let it read', async () => {
		const viewer: FluxAgentNetworkConnection = await connect('viewer', 1);

		expect(await rejectionOf(viewer.cacheSubscriber(probeReading('18')))).toBe('not-authorized');
		// The refusal is per key: the allowed key still opens on the same connection.
		const reader: FluxCacheSubscriber<TReading> = await viewer.cacheSubscriber(probeReading('17'));
		reader.leave();
	});

	it('refuses a viewer, and a probe on another probe\'s key, when the writer opens', async () => {
		const viewer: FluxAgentNetworkConnection = await connect('viewer', 1);
		const probe: FluxAgentNetworkConnection = await connect('probe-17', 0);

		expect(await rejectionOf(viewer.cacheWriter(probeReading('17')))).toBe('not-authorized');
		expect(await rejectionOf(probe.cacheWriter(probeReading('18')))).toBe('not-authorized');
	});
});
