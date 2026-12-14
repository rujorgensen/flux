/**
 * Channel Messages with `secretKey` (FLUX-30): Agents with the same key read
 * each other's Messages; Agents without it, or with another key, get nothing.
 * An Agent with a key still reads plain Messages.
 */
import { FluxAuthority } from '@persistica/flux-authority';
import { FluxAgent } from '@persistica/flux-agent';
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

const NETWORK_ID: string = 'message-encryption';
const NETWORK_ACCESS_TOKEN: string = 'message-encryption-network-access-token';
const CHANNEL_NAME: string = 'farm';

describe('Channel Messages with secretKey', () => {
    const port: number = generateRandomSafePort();
    const agents: FluxAgent[] = [];
    let mesh: Subprocess;
    let fluxAuthority: FluxAuthority;

    const join = async (
        secretKey: string | undefined,
    ) => {
        const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${port}`, secretKey });
        agents.push(agent);
        const channel = await (await agent.connect('code')).joinChannel(CHANNEL_NAME);
        const received: unknown[] = [];
        channel.onPublish<unknown>((message: unknown) => received.push(message));

        return { channel, received };
    };

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);
        mesh = await spawnMesh(port, undefined);

        fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${port}` });
        await fluxAuthority.registerAuthority({
            networkAccessToken: NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
        });
    }, 20_000);

    afterAll(async () => {
        for (const agent of agents) {
            agent.disconnect();
        }

        fluxAuthority.disconnect();
        mesh.kill('SIGTERM');
        await mesh.exited;
    });

    it('delivers encrypted Messages only to Agents with the same secretKey, in order', async () => {
        const sender = await join('farm-secret');
        const sameKey = await join('farm-secret');
        const noKey = await join(undefined);
        const otherKey = await join('other-secret');

        sender.channel.publish({ celsius: 21 });
        sender.channel.publish('o: looks like JSON');
        sender.channel.publish({ celsius: 22 });

        await waitFor(() => sameKey.received.length === 3, 3_000, 'three Messages at the Agent with the same key');
        expect(sameKey.received).toEqual([{ celsius: 21 }, 'o: looks like JSON', { celsius: 22 }]);

        // The Messages above passed the Mesh before this point.
        await Bun.sleep(300);
        expect(noKey.received).toEqual([]);
        expect(otherKey.received).toEqual([]);

        // A plain Message still reads.
        noKey.channel.publish('plain');
        await waitFor(() => sameKey.received.length === 4, 3_000, 'the plain Message at the Agent with a key');
        expect(sameKey.received[3]).toBe('plain');
    }, 20_000);
});
