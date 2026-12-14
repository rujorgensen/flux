/**
 * #555: an Authority sees its Agents connect and go, removes one from a
 * channel, and disconnects it. An Authority of another network can do none of
 * this. The Authority and the Agent are on different Processes, so every
 * request crosses Redis.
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

const NETWORK_ID: string = 'authority-agent-sessions';
const NETWORK_ACCESS_TOKEN: string = 'authority-agent-sessions-network-access-token';
const OTHER_NETWORK_ID: string = 'authority-agent-sessions-other';
const OTHER_NETWORK_ACCESS_TOKEN: string = 'authority-agent-sessions-other-network-access-token';
const CHANNEL_NAME: string = 'session-channel';

describe('Authority control of Agent sessions (#555)', () => {
    const ports: number[] = [generateRandomSafePort(), generateRandomSafePort()];
    const meshes: Subprocess[] = [];
    const authorities: FluxAuthority[] = [];
    let fluxAgent: FluxAgent | undefined;

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);
        await seedNetworkTokens(redisURL, OTHER_NETWORK_ID, [OTHER_NETWORK_ACCESS_TOKEN]);

        for (const port of ports) {
            meshes.push(await spawnMesh(port, undefined));
        }
    }, 20_000);

    afterAll(async () => {
        fluxAgent?.disconnect();

        for (const authority of authorities) {
            authority.disconnect();
        }

        for (const mesh of meshes) {
            mesh.kill('SIGTERM');
            await mesh.exited;
        }
    });

    it('reports, revokes and disconnects only Agents of its own network', async () => {
        const connected: Array<{ address: string; claim: string | undefined; }> = [];
        const disconnected: string[] = [];
        const emptied: string[] = [];
        let revoked: number = 0;

        // The Authority is on Process A.
        const fluxAuthority: FluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${ports[0]}` });
        authorities.push(fluxAuthority);
        const authorityConnection = await fluxAuthority.registerAuthority({
            networkAccessToken: NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (): Promise<string> => Promise.resolve('session-42'),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
        });

        authorityConnection.onAgentConnected((agent) => connected.push(agent));
        authorityConnection.onAgentDisconnected((address: string) => disconnected.push(address));
        authorityConnection.networkChannelEventEmitter.on('emptyChannel', (channelName: string) => emptied.push(channelName));

        // An Authority of another network, also on Process A.
        const otherAuthority: FluxAuthority = new FluxAuthority(OTHER_NETWORK_ID, { domain: `http://localhost:${ports[0]}` });
        authorities.push(otherAuthority);
        const otherConnection = await otherAuthority.registerAuthority({
            networkAccessToken: OTHER_NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (): Promise<string> => Promise.resolve('other'),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
        });
        const otherConnected: string[] = [];

        otherConnection.onAgentConnected((agent) => otherConnected.push(agent.address));
        // Let Process A subscribe to the events in Redis.
        await Bun.sleep(200);

        // The Agent is on Process B.
        fluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${ports[1]}` });
        const agentConnection = await fluxAgent.connect('code-to-access-network', 'session-agent');

        await waitFor(() => connected.length === 1, 2_000, 'the Agent connected event');
        expect(connected[0]?.claim).toBe('session-42');
        const address = connected[0]!.address as Parameters<typeof authorityConnection.disconnectAgent>[0];

        const channel = await agentConnection.joinChannel(CHANNEL_NAME);
        const received: string[] = [];

        channel.onRevoked(() => revoked++);
        channel.onPublish((message: string) => received.push(message));

        // The other network's Authority: refused without an error.
        otherConnection.removeAgentFromChannel(address, CHANNEL_NAME);
        otherConnection.disconnectAgent(address);
        await Bun.sleep(500);
        expect(revoked).toBe(0);
        expect(disconnected).toEqual([]);
        expect(otherConnected).toEqual([]);

        // Remove the Agent from the channel: it stays connected.
        authorityConnection.removeAgentFromChannel(address, CHANNEL_NAME);
        await waitFor(() => revoked === 1, 2_000, 'the revoked event');
        await waitFor(() => emptied.includes(CHANNEL_NAME), 2_000, 'the emptyChannel event');

        // The Authority publishes; the revoked Agent gets nothing.
        authorityConnection.getChannel(CHANNEL_NAME).publish('after-revoke');
        await Bun.sleep(300);
        expect(received).toEqual([]);
        expect(disconnected).toEqual([]);

        // Disconnect the Agent.
        authorityConnection.disconnectAgent(address);
        await waitFor(() => disconnected.length === 1, 2_000, 'the Agent disconnected event');
        expect(disconnected).toEqual([address]);
    }, 20_000);
});
