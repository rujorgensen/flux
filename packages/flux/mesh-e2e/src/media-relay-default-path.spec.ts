/**
 * The Media Relay with no setup (FLUX-35): neither the Mesh nor the Relay has
 * Relay env. They share a ticket secret through the Mesh's Redis, and the Mesh
 * sends clients to `/relay/` on the host they connected to, where a proxy
 * passes them to the Relay.
 */
import {
    FluxAuthority,
    type FluxAuthorityNetworkConnection,
} from '@persistica/flux-authority';
import {
    type FluxBroadcast,
    type IMediaFrame,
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
import { MediaRelay, resolveRelaySecret } from '@flux/relay';
import {
    generateRandomSafePort,
    seedNetworkTokens,
} from '@flux/mesh/test/setup/infrastructure';
import { waitFor } from './reconnect-helpers';
import { spawnMesh } from './fixtures/spawn-mesh';
import { startPathProxy } from './fixtures/path-proxy.fixture';

const NETWORK_ID: string = 'media-relay-default-path';
const NETWORK_ACCESS_TOKEN: string = 'media-relay-default-path-network-access-token';

describe('Media Relay on the Mesh domain, with no Relay env', () => {
    const meshPort: number = generateRandomSafePort();
    const agents: FluxAgent[] = [];
    let mesh: Subprocess;
    let relay: MediaRelay;
    let proxy: Bun.Server<unknown>;
    let fluxAuthority: FluxAuthority;
    let authority: FluxAuthorityNetworkConnection;

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        delete process.env['FLUX_MEDIA_RELAY_URL'];
        delete process.env['FLUX_MEDIA_RELAY_SECRET'];
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

        // As apps/backend/relay does without FLUX_MEDIA_RELAY_SECRET.
        relay = new MediaRelay({ port: 0, secret: await resolveRelaySecret(undefined, redisURL) });
        mesh = await spawnMesh(meshPort, undefined);
        proxy = startPathProxy(meshPort, relay.port) as Bun.Server<unknown>;

        fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${proxy.port}` });
        authority = await fluxAuthority.registerAuthority({
            networkAccessToken: NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (identification: string): Promise<string> => Promise.resolve(identification),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
            authorizeBroadcastAccess: (_name: string, identification: string) => Promise.resolve(identification === 'camera' ? 'broadcaster' : 'receiver'),
        });
    }, 30_000);

    afterAll(async () => {
        for (const agent of agents) {
            agent.disconnect();
        }

        fluxAuthority.disconnect();
        mesh.kill('SIGTERM');
        await mesh.exited;
        await proxy.stop(true);
        await relay.stop();
    });

    it('answers the Relay health check through the proxy', async () => {
        const response: Response = await fetch(`http://localhost:${proxy.port}/relay/health`);

        expect(await response.text()).toBe('ok');
    });

    it('sends Frames through the Relay at /relay/ on the Mesh host', async () => {
        const join = async (identification: 'camera' | 'viewer'): Promise<FluxBroadcast> => {
            const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${proxy.port}` });
            agents.push(agent);

            return (await agent.connect(identification)).joinBroadcast('cam');
        };

        await authority.createBroadcast('cam');

        const receiver: FluxBroadcast = await join('viewer');
        const sender: FluxBroadcast = await join('camera');
        const received: IMediaFrame[] = [];
        receiver.on('frame', (frame: IMediaFrame) => received.push(frame));

        await waitFor(() => (sender.path === 'websocket') && (receiver.path === 'websocket'), 5_000, 'both paths to the Relay');

        const frame: IMediaFrame = { track: 'main', keyframe: true, timestamp: 1, data: new Uint8Array([1, 2, 3]) };
        sender.sendFrame(frame);

        await waitFor(() => received.length === 1, 3_000, 'the Frame at the Receiver');
        expect(received).toEqual([frame]);
    }, 20_000);
});
