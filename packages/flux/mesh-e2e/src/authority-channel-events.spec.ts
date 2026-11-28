/**
 * The Authority gets `createChannel` and `emptyChannel` for Channels on every mesh
 * Process, not only on its own. Before the fix, the mesh subscribed to the pattern
 * `~*` with a plain SUBSCRIBE, so these events never crossed Processes.
 */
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
import type { Subprocess } from 'bun';
import {
    generateRandomSafePort,
    seedNetworkTokens,
} from '@flux/mesh/test/setup/infrastructure';
import { waitFor } from './reconnect-helpers';
import { spawnMesh } from './fixtures/spawn-mesh';

const NETWORK_ID: string = 'authority-channel-events';
const NETWORK_ACCESS_TOKEN: string = 'authority-channel-events-network-access-token';
const CHANNEL_NAME: string = 'remote-channel';

describe('Authority Channel events across Processes', () => {
    const ports: number[] = [generateRandomSafePort(), generateRandomSafePort()];
    const meshes: Subprocess[] = [];
    let fluxAuthority: FluxAuthority | undefined;
    let fluxAgent: FluxAgent | undefined;

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

        for (const port of ports) {
            meshes.push(await spawnMesh(port, undefined));
        }
    }, 20_000);

    afterAll(async () => {
        fluxAgent?.disconnect();
        fluxAuthority?.disconnect();

        for (const mesh of meshes) {
            mesh.kill('SIGTERM');
            await mesh.exited;
        }
    });

    it('reports a Channel created and emptied on another Process', async () => {
        const created: string[] = [];
        const emptied: string[] = [];

        // The Authority is on Process A.
        fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${ports[0]}` });
        const authorityConnection = await fluxAuthority.registerAuthority({
            networkAccessToken: NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
        });

        authorityConnection.networkChannelEventEmitter.on('createChannel', (channelName: string) => created.push(channelName));
        authorityConnection.networkChannelEventEmitter.on('emptyChannel', (channelName: string) => emptied.push(channelName));
        // Let Process A subscribe to the events in Redis.
        await Bun.sleep(200);

        // The only Member is on Process B.
        fluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${ports[1]}` });
        const agentConnection = await fluxAgent.connect('code-to-access-network', 'remote-agent');

        await agentConnection.joinChannel(CHANNEL_NAME);
        await waitFor(() => created.includes(CHANNEL_NAME), 2_000, 'the createChannel event');

        await agentConnection.leaveChannel(CHANNEL_NAME);
        await waitFor(() => emptied.includes(CHANNEL_NAME), 2_000, 'the emptyChannel event');

        // Each event arrives once, also with the local publish on Process B.
        expect(created).toEqual([CHANNEL_NAME]);
        expect(emptied).toEqual([CHANNEL_NAME]);
    }, 20_000);
});
