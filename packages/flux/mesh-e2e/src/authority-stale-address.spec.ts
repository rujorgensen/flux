import {
	FluxMeshServer,
} from '@flux/mesh';
import {
	FluxAuthority,
} from '@persistica/flux-authority';
import {
	FluxAgent,
} from '@persistica/flux-agent';
import { RedisClient } from 'bun';
import {
	describe,
	it,
	beforeAll,
	afterAll,
	expect,
} from 'bun:test';
import {
	generateRandomSafePort,
} from '@flux/mesh/test/setup/infrastructure';
import {
	startMesh,
	waitFor,
} from './reconnect-helpers';

const NETWORK_ID: string = 'stale-address-network';
const NETWORK_ACCESS_TOKEN: string = 'stale-address-network-access-token';
const AUTHORITIES_KEY: string = `networks/${NETWORK_ID}/authorities`;

const readAuthorityAddresses = (
	redis: RedisClient,
): Promise<string[]> => redis.send('SMEMBERS', [AUTHORITIES_KEY]) as Promise<string[]>;

// Writes what a Mesh container leaves in Redis when a deploy replaces it.
const writeLeftoverAuthority = async (
	redis: RedisClient,
	processAddress: string,
	clientId: string,
	withProcessRecord: boolean,
): Promise<string> => {
	const address: string = `${processAddress}/${clientId}`;

	await redis.send('SADD', [AUTHORITIES_KEY, address]);
	await redis.send('HSET', ['~/clients', clientId, NETWORK_ID]);

	if (withProcessRecord) {
		await redis.send('SADD', [`~/machines/processes/${processAddress}/authorities`, clientId]);
		// A heartbeat from long ago: the Process is dead.
		await redis.send('ZADD', ['~machines/processes', '1', processAddress]);
	}

	return address;
};

describe('Authority addresses left by a replaced Mesh (FLUX-83)', () => {
	let fluxMeshServer: FluxMeshServer;
	let redis: RedisClient;
	const fluxServerPort: number = generateRandomSafePort();
	const fluxDomain: string = `http://localhost:${fluxServerPort}`;

	beforeAll(async () => {
		fluxMeshServer = await startMesh(fluxServerPort, NETWORK_ID, NETWORK_ACCESS_TOKEN);
		redis = new RedisClient(globalThis['infrastructureRedisURL']!);
		await redis.connect();
	});

	afterAll(async () => {
		redis.close();
		await fluxMeshServer.stop();
	});

	it('the orphan cleanup removes the address of a dead Process', async () => {
		const address: string = await writeLeftoverAuthority(redis, 'deadmachine01/1', 'reaped-authority-id', true);

		await fluxMeshServer.cleanupOrphans();

		expect(await readAuthorityAddresses(redis)).not.toContain(address);
	});

	it('a leftover address with no Process record does not block sign-on, and the Mesh removes it', async () => {
		const states: string[] = [];

		const fluxAuthority = new FluxAuthority(
			NETWORK_ID,
			{
				domain: fluxDomain,
			},
		);

		fluxAuthority.onNetworkState((state: string) => {
			states.push(state);
		});

		await fluxAuthority.registerAuthority({
			networkAccessToken: NETWORK_ACCESS_TOKEN,
			authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
			authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
		});

		await waitFor(() => states.includes('connected'), 2_000, 'the Authority to connect');

		// Production after a deploy: the old container's record is gone, its address is not.
		const leftover: string = await writeLeftoverAuthority(redis, 'deadmachine02/1', 'leftover-authority-id', false);

		// The Mesh picks an address at random, so sign on until it has tried the leftover.
		for (let attempt: number = 0; (attempt < 20) && (await readAuthorityAddresses(redis)).includes(leftover); attempt++) {
			const fluxAgent = new FluxAgent(
				NETWORK_ID,
				{
					domain: fluxDomain,
				},
			);

			expect(await fluxAgent.connect('claim', `agent-${attempt}`)).toBeTruthy();

			fluxAgent.disconnect();
		}

		expect(await readAuthorityAddresses(redis)).not.toContain(leftover);

		fluxAuthority.disconnect();
	}, 60_000);

	it('approvals never wait for an Authority that is gone (FLUX-84)', async () => {
		const states: string[] = [];
		const fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: fluxDomain });
		fluxAuthority.onNetworkState((state: string) => {
			states.push(state);
		});

		await fluxAuthority.registerAuthority({
			networkAccessToken: NETWORK_ACCESS_TOKEN,
			authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
			authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
		});
		await waitFor(() => states.includes('connected'), 2_000, 'the Authority to connect');

		const [liveAddress] = await readAuthorityAddresses(redis);

		// These Processes stopped, and no cleanup ran yet. Five, so a random pick hits one almost every time.
		const deadProcesses: string[] = await Promise.all([1, 2, 3, 4, 5].map((id: number): Promise<string> =>
			writeLeftoverAuthority(redis, `deadmachine03/${id}`, `dead-process-authority-${id}`, true),
		));
		// This Process is alive, but the socket is not there: a container that restarts keeps its address.
		const deadSocket: string = await writeLeftoverAuthority(redis, liveAddress!.slice(0, liveAddress!.lastIndexOf('/')), 'dead-socket-authority-id', false);

		const fluxAgent = new FluxAgent(NETWORK_ID, { domain: fluxDomain });
		const connection = await fluxAgent.connect('claim', 'agent-approvals');

		// The Mesh picks an address at random. A join that waits for a gone Authority fails after 2 s.
		for (let index: number = 0; index < 20; index++) {
			await connection.joinChannel(`channel-${index}`);
		}

		const addresses: string[] = await readAuthorityAddresses(redis);
		expect(addresses).toContain(liveAddress);
		expect(addresses).not.toContain(deadSocket);
		// Left to the orphan cleanup: only it frees all that the Process held.
		expect(addresses).toEqual(expect.arrayContaining(deadProcesses));

		fluxAgent.disconnect();
		fluxAuthority.disconnect();
	}, 60_000);
});
