/**
 * ADR-0005 Delivery Paths across real mesh Processes on one Machine: Channel
 * messages reach Members on other Processes exactly once, over the machine path
 * (Unix sockets) and over the mesh path (Redis) alone, and a Process without
 * Members never subscribes to the Channel's traffic. When the machine path serves
 * every listener, no copy goes to Redis, until a Portal packet view listens.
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
import { RedisClient, type Subprocess } from 'bun';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    generateRandomSafePort,
    seedNetworkTokens,
} from '@flux/mesh/test/setup/infrastructure';
import { RedisConnection } from '../../mesh/src/routing/redis/redis-connection.class';
import { waitFor } from './reconnect-helpers';

const NETWORK_ACCESS_TOKEN: string = 'delivery-paths-network-access-token';
const CODE_TO_ACCESS_NETWORK: string = 'code-to-access-network';
const CHANNEL_NAME: string = 'delivery-paths-channel';

const spawnMesh = async (
    port: number,
    socketDir: string | undefined,
): Promise<Subprocess> => {
    const child: Subprocess<'ignore', 'pipe', 'inherit'> = Bun.spawn(
        ['bun', path.join(import.meta.dir, 'fixtures/mesh-process.fixture.ts')],
        {
            env: {
                ...process.env,
                FLUX_TEST_MESH_PORT: String(port),
                FLUX_MACHINE_SOCKET_DIR: socketDir ?? '',
            },
            stdout: 'pipe',
            stderr: 'inherit',
        },
    );

    const reader = child.stdout.getReader();
    const decoder: TextDecoder = new TextDecoder();
    let output: string = '';

    while (!output.includes('ready')) {
        const { value, done } = await reader.read();

        if (done) {
            throw new Error(`Mesh on port ${port} exited before it was ready`);
        }

        output += decoder.decode(value);
    }

    reader.releaseLock();
    // Keep draining stdout so the child never blocks on a full pipe.
    void child.stdout.pipeTo(new WritableStream());

    return child;
};

const connectAuthority = async (
    networkId: string,
    port: number,
): Promise<FluxAuthority> => {
    const states: string[] = [];
    const fluxAuthority: FluxAuthority = new FluxAuthority(networkId, { domain: `http://localhost:${port}` });

    fluxAuthority.onNetworkState((state: string) => states.push(state));

    await fluxAuthority.registerAuthority({
        networkAccessToken: NETWORK_ACCESS_TOKEN,
        authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
        authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
    });

    await waitFor(() => states.includes('connected'), 2_000, 'the Authority to connect');

    return fluxAuthority;
};

const joinAsAgent = async (
    networkId: string,
    port: number,
    name: string,
    received: string[],
) => {
    const fluxAgent: FluxAgent = new FluxAgent(networkId, { domain: `http://localhost:${port}` });
    const connection = await fluxAgent.connect(CODE_TO_ACCESS_NETWORK, name);
    const channel = await connection.joinChannel(CHANNEL_NAME);

    channel.onPublish<string>((message: string) => {
        received.push(message);
    });

    return { fluxAgent, channel };
};

const readTrafficSubscriberCount = async (
    redisURL: string,
    networkId: string,
): Promise<number> => {
    const client: RedisClient = new RedisClient(redisURL);
    const reply = await client.send('PUBSUB', ['NUMSUB', `~networks/${networkId}/channels/${CHANNEL_NAME}`]) as [string, number];

    client.close();

    return Number(reply[1]);
};

describe.each([
    ['machine path (Unix sockets)', true],
    ['mesh path only (no socket directory)', false],
])('ADR-0005 delivery paths: %s', (_label: string, useMachinePath: boolean) => {
    const networkId: string = `delivery-paths-${useMachinePath ? 'machine' : 'mesh'}`;
    const ports: number[] = [generateRandomSafePort(), generateRandomSafePort(), generateRandomSafePort()];
    const meshes: Subprocess[] = [];
    let socketDir: string | undefined;
    let fluxAuthority: FluxAuthority | undefined;
    const clients: FluxAgent[] = [];
    const receivedOnA: string[] = [];
    const receivedOnB: string[] = [];
    let a: Awaited<ReturnType<typeof joinAsAgent>>;
    let b: Awaited<ReturnType<typeof joinAsAgent>>;

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, networkId, [NETWORK_ACCESS_TOKEN]);

        socketDir = useMachinePath ? fs.mkdtempSync(path.join(os.tmpdir(), 'flux-sockets-')) : undefined;

        for (const port of ports) {
            meshes.push(await spawnMesh(port, socketDir));
        }

        fluxAuthority = await connectAuthority(networkId, ports[0]);
    }, 20_000);

    afterAll(async () => {
        for (const client of clients) {
            client.disconnect();
        }

        fluxAuthority?.disconnect();

        for (const mesh of meshes) {
            mesh.kill('SIGTERM');
            await mesh.exited;
        }

        if (socketDir) {
            fs.rmSync(socketDir, { recursive: true, force: true });
        }
    });

    it('delivers each message once to Members on other Processes, and never to a Process without Members', async () => {
        // Members on Process A and Process B. Process C holds none.
        a = await joinAsAgent(networkId, ports[0], 'agent-a', receivedOnA);
        b = await joinAsAgent(networkId, ports[1], 'agent-b', receivedOnB);
        clients.push(a.fluxAgent, b.fluxAgent);

        // Only the two Member Processes subscribe to the Channel's traffic.
        expect(await readTrafficSubscriberCount(globalThis['infrastructureRedisURL']!, networkId)).toBe(2);

        // Watch the mesh copies. This tap does not announce itself, so the mesh does not count it as a listener.
        const tap: RedisClient = new RedisClient(globalThis['infrastructureRedisURL']!);
        let meshCopies: number = 0;

        await tap.subscribe(`~networks/${networkId}/channels/${CHANNEL_NAME}`, () => {
            meshCopies++;
        });

        // Publish through the flip overlap window and after it.
        const sent: string[] = [];

        for (let i = 0; i < 30; i++) {
            a.channel.publish(`a-${i}`);
            b.channel.publish(`b-${i}`);
            sent.push(`a-${i}`, `b-${i}`);
            await Bun.sleep(50);
        }

        await waitFor(() => (receivedOnB.length >= 30) && (receivedOnA.length >= 30), 5_000, 'all messages to arrive');
        // Give any duplicate time to show up.
        await Bun.sleep(300);

        tap.close();

        // Once the links settle, the mesh copy is skipped. Without links every message rides Redis.
        if (useMachinePath) {
            expect(meshCopies).toBeLessThan(sent.length);
        } else {
            expect(meshCopies).toBe(sent.length);
        }

        // Exactly once. Order is not asserted: the overlap window may interleave the two paths.
        expect(receivedOnB.toSorted()).toEqual(sent.filter((message: string) => message.startsWith('a-')).toSorted());
        expect(receivedOnA.toSorted()).toEqual(sent.filter((message: string) => message.startsWith('b-')).toSorted());
    }, 20_000);

    it('sends the mesh copy while a Portal packet view listens, and stops after it leaves', async () => {
        // The Portal backend uses this class for its live packet view.
        const portalConnection: RedisConnection = new RedisConnection(globalThis['infrastructureRedisURL']!);
        const tap: RedisClient = new RedisClient(globalThis['infrastructureRedisURL']!);
        const servedByMachinePath: string[] = [];
        const seenByPortal: string[] = [];
        const onPacket = (_clientId: string, data: string): void => {
            seenByPortal.push(data);
        };

        await tap.subscribe(`~networks/${networkId}/channels/${CHANNEL_NAME}`, (payload: string) => {
            servedByMachinePath.push(payload.slice(0, payload.indexOf(':')).split(';')[3] ?? '');
        });

        await portalConnection.subscribeToNetworkChannel(networkId, CHANNEL_NAME, onPacket);
        // Let both Processes read the announcement.
        await Bun.sleep(200);

        for (let i = 0; i < 10; i++) {
            a.channel.publish(`portal-a-${i}`);
            b.channel.publish(`portal-b-${i}`);
        }

        await waitFor(() => seenByPortal.length >= 20, 5_000, 'the Portal to see all messages');

        // The machine path still serves the Member Processes; the Redis copy is for the Portal only.
        expect(servedByMachinePath.length).toBe(20);
        expect(servedByMachinePath.every((served: string) => served !== '')).toBe(useMachinePath);

        portalConnection.unsubscribeFromNetworkChannel(networkId, CHANNEL_NAME, onPacket);
        await Bun.sleep(200);
        servedByMachinePath.length = 0;

        a.channel.publish('after-portal');
        await waitFor(() => receivedOnB.includes('after-portal'), 2_000, 'the message after the Portal left');
        await Bun.sleep(100);
        tap.close();
        await portalConnection.disconnect();

        expect(servedByMachinePath.length).toBe(useMachinePath ? 0 : 1);
    }, 20_000);
});
