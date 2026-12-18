import {
	FluxMeshServer,
} from '@flux/mesh';
import {
	FluxAuthority,
} from '@persistica/flux-authority';
import {
	FluxAgent,
} from '@persistica/flux-agent';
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

const NETWORK_ID: string = 'slow-answer-network';
const NETWORK_ACCESS_TOKEN: string = 'slow-answer-network-access-token';
const SLOW_CLAIM: string = 'slow-claim';
const FAST_CLAIM: string = 'fast-claim';
// Longer than the Mesh RPC timeout (5 s), so the first sign-on times out.
const SLOW_ANSWER_MS: number = 6_000;

describe('Authority after one slow answer (FLUX-83)', () => {
	let fluxMeshServer: FluxMeshServer;
	const fluxServerPort: number = generateRandomSafePort();
	const fluxDomain: string = `http://localhost:${fluxServerPort}`;

	beforeAll(async () => {
		fluxMeshServer = await startMesh(fluxServerPort, NETWORK_ID, NETWORK_ACCESS_TOKEN);
	});

	afterAll(async () => {
		await fluxMeshServer.stop();
	});

	it('still accepts new Agents after one sign-on times out', async () => {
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
			authorizeAgentConnection: async (
				auth: unknown,
			): Promise<string> => {
				if (auth === SLOW_CLAIM) {
					await new Promise((resolve) => setTimeout(resolve, SLOW_ANSWER_MS));
				}

				return 'allowed';
			},
			authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
		});

		await waitFor(() => states.includes('connected'), 2_000, 'the Authority to connect');

		// The incident: one sign-on whose answer comes after the RPC timeout.
		const slowResponse: Response = await fetch(
			`${fluxDomain}/auth/network-client?networkId=${NETWORK_ID}`,
			{
				method: 'POST',
				headers: {
					'x-flux-content-type': 'text/plain',
				},
				body: SLOW_CLAIM,
			},
		);

		expect(slowResponse.ok).toBe(false);

		// The Authority socket stays open and never signs on again, so the Mesh
		// must still know it: the next Agent signs on with no Authority restart.
		const fluxAgent = new FluxAgent(
			NETWORK_ID,
			{
				domain: fluxDomain,
			},
		);

		expect(await fluxAgent.connect(FAST_CLAIM, 'agent-after-slow-answer')).toBeTruthy();
		expect(states.filter((state) => state === 'connected')).toHaveLength(1);

		fluxAgent.disconnect();
		fluxAuthority.disconnect();
	}, 30_000);
});
