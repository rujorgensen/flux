/**
 * The Broadcast model (ADR-0006, FLUX-24) on two Mesh Processes: the Authority
 * creates a Broadcast and grants the Broadcaster seat or receive rights, and
 * every Member gets the live / offline state, also across Processes.
 */
import {
    FluxAuthority,
    type FluxAuthorityNetworkConnection,
} from '@persistica/flux-authority';
import {
    type FluxAgentNetworkConnection,
    type FluxBroadcast,
    FluxAgent,
} from '@persistica/flux-agent';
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
import { killSocket, waitFor } from './reconnect-helpers';
import { spawnMesh } from './fixtures/spawn-mesh';

/** The rejection message, or 'resolved' if the promise resolved. */
const rejectionOf = (
    promise: Promise<unknown>,
): Promise<string> => promise.then((): string => 'resolved', (error: Error): string => error.message);

const NETWORK_ID: string = 'broadcast-model';
const NETWORK_ACCESS_TOKEN: string = 'broadcast-model-network-access-token';

describe('Broadcast model across Processes', () => {
    const ports: number[] = [generateRandomSafePort(), generateRandomSafePort()];
    const meshes: Subprocess[] = [];
    const agents: FluxAgent[] = [];
    let fluxAuthority: FluxAuthority;
    let authority: FluxAuthorityNetworkConnection;

    /** Connects an Agent to Process `processIndex`. Its identification picks the role. */
    const connect = async (
        identification: 'camera' | 'viewer' | 'stranger',
        processIndex: number,
    ): Promise<{ agent: FluxAgent; connection: FluxAgentNetworkConnection; }> => {
        const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${ports[processIndex]}` });
        agents.push(agent);

        return { agent, connection: await agent.connect(identification) };
    };

    const recordStates = (
        broadcast: FluxBroadcast,
    ): string[] => {
        const states: string[] = [];
        broadcast.on('state', (state: string) => states.push(state));
        broadcast.on('deleted', () => states.push('deleted'));

        return states;
    };

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

        for (const port of ports) {
            meshes.push(await spawnMesh(port, undefined));
        }

        fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${ports[0]}` });
        authority = await fluxAuthority.registerAuthority({
            networkAccessToken: NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (identification: string): Promise<string> => Promise.resolve(identification),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
            authorizeBroadcastAccess: (_broadcastName, identification: string) => Promise.resolve(
                identification === 'camera' ? 'broadcaster' : identification === 'viewer' ? 'receiver' : false,
            ),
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

    it('goes live and offline with the Broadcaster, for a Receiver on another Process', async () => {
        await authority.createBroadcast('farm-cam');

        const viewer = await connect('viewer', 1);
        const received: FluxBroadcast = await viewer.connection.joinBroadcast('farm-cam');
        const states: string[] = recordStates(received);

        expect(received.role).toBe('receiver');
        expect(received.state).toBe('offline');

        const camera = await connect('camera', 0);
        const sent: FluxBroadcast = await camera.connection.joinBroadcast('farm-cam');

        expect(sent.role).toBe('broadcaster');
        expect(sent.state).toBe('live');
        await waitFor(() => received.state === 'live', 2_000, 'the Receiver to see live');

        await sent.leave();
        await waitFor(() => received.state === 'offline', 2_000, 'the Receiver to see offline');

        // The Receiver stays subscribed and resumes when a Broadcaster comes back.
        await camera.connection.joinBroadcast('farm-cam');
        await waitFor(() => received.state === 'live', 2_000, 'the Receiver to see live again');

        expect(states).toEqual(['live', 'offline', 'live']);
    }, 20_000);

    it('frees the seat when the Broadcaster disconnects', async () => {
        await authority.createBroadcast('seat-cam');

        const viewer = await connect('viewer', 1);
        const received: FluxBroadcast = await viewer.connection.joinBroadcast('seat-cam');

        const first = await connect('camera', 0);
        await first.connection.joinBroadcast('seat-cam');
        await waitFor(() => received.state === 'live', 2_000, 'live');

        // A second Broadcaster cannot take a held seat.
        const second = await connect('camera', 1);
        expect(await rejectionOf(second.connection.joinBroadcast('seat-cam'))).toContain('The Broadcaster seat is taken');

        first.agent.disconnect();
        await waitFor(() => received.state === 'offline', 2_000, 'offline after the disconnect');

        expect((await second.connection.joinBroadcast('seat-cam')).state).toBe('live');
    }, 20_000);

    it('gives the seat back to a Broadcaster whose socket dropped', async () => {
        await authority.createBroadcast('drop-cam');

        const viewer = await connect('viewer', 0);
        const received: FluxBroadcast = await viewer.connection.joinBroadcast('drop-cam');
        const states: string[] = recordStates(received);

        const camera = await connect('camera', 1);
        await camera.connection.joinBroadcast('drop-cam');
        await waitFor(() => received.state === 'live', 2_000, 'live');

        killSocket(camera.agent);
        await waitFor(() => states.includes('offline'), 5_000, 'offline after the drop');
        await waitFor(() => received.state === 'live', 10_000, 'live after the Broadcaster rejoined');

        expect(states).toEqual(['live', 'offline', 'live']);
    }, 20_000);

    it('keeps a Receiver subscribed when its own socket drops', async () => {
        await authority.createBroadcast('viewer-drop-cam');

        const viewer = await connect('viewer', 0);
        const received: FluxBroadcast = await viewer.connection.joinBroadcast('viewer-drop-cam');

        killSocket(viewer.agent);
        // Let the Agent sign on again and rejoin.
        await Bun.sleep(4_000);

        const camera = await connect('camera', 1);
        await camera.connection.joinBroadcast('viewer-drop-cam');

        await waitFor(() => received.state === 'live', 3_000, 'live on the rejoined Receiver');
    }, 20_000);

    it('exists with no Members', async () => {
        await authority.createBroadcast('empty-cam');

        const viewer = await connect('viewer', 0);
        await (await viewer.connection.joinBroadcast('empty-cam')).leave();

        const camera = await connect('camera', 1);
        expect((await camera.connection.joinBroadcast('empty-cam')).state).toBe('live');
    }, 20_000);

    it('refuses a join the Authority does not grant', async () => {
        await authority.createBroadcast('private-cam');

        const stranger = await connect('stranger', 0);

        expect(await rejectionOf(stranger.connection.joinBroadcast('private-cam'))).toContain('Not authorized');
    }, 20_000);

    it('refuses a join to a Broadcast that was never created', async () => {
        const viewer = await connect('viewer', 0);
        const camera = await connect('camera', 1);

        expect(await rejectionOf(viewer.connection.joinBroadcast('missing-cam'))).toContain('Broadcast not found');
        expect(await rejectionOf(camera.connection.joinBroadcast('missing-cam'))).toContain('Broadcast not found');
    }, 20_000);

    it('tells every Member when the Authority deletes the Broadcast', async () => {
        await authority.createBroadcast('doomed-cam');

        const viewer = await connect('viewer', 1);
        const camera = await connect('camera', 0);
        const viewerStates: string[] = recordStates(await viewer.connection.joinBroadcast('doomed-cam'));
        const cameraStates: string[] = recordStates(await camera.connection.joinBroadcast('doomed-cam'));

        await authority.deleteBroadcast('doomed-cam');

        await waitFor(() => viewerStates.includes('deleted') && cameraStates.includes('deleted'), 2_000, 'deleted on both Members');
        expect(await rejectionOf(viewer.connection.joinBroadcast('doomed-cam'))).toContain('Broadcast not found');
    }, 20_000);

    it('lets the same name be created again after a delete', async () => {
        await authority.createBroadcast('reborn-cam');
        const camera = await connect('camera', 0);
        await camera.connection.joinBroadcast('reborn-cam');

        await authority.deleteBroadcast('reborn-cam');
        await authority.createBroadcast('reborn-cam');

        // The old seat is gone with the old Broadcast.
        const second = await connect('camera', 1);
        expect((await second.connection.joinBroadcast('reborn-cam')).state).toBe('live');
    }, 20_000);
});

describe('Broadcast with an Authority that has no Broadcast callback', () => {
    const port: number = generateRandomSafePort();
    let mesh: Subprocess;
    let fluxAuthority: FluxAuthority;
    let fluxAgent: FluxAgent;

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, 'broadcast-no-callback', ['broadcast-no-callback-token']);
        mesh = await spawnMesh(port, undefined);
    }, 30_000);

    afterAll(async () => {
        fluxAgent.disconnect();
        fluxAuthority.disconnect();
        mesh.kill('SIGTERM');
        await mesh.exited;
    });

    it('refuses every Agent, and Channels still work', async () => {
        fluxAuthority = new FluxAuthority('broadcast-no-callback', { domain: `http://localhost:${port}` });
        const authority: FluxAuthorityNetworkConnection = await fluxAuthority.registerAuthority({
            networkAccessToken: 'broadcast-no-callback-token',
            authorizeAgentConnection: (): Promise<string> => Promise.resolve('allowed'),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
        });
        await authority.createBroadcast('cam');

        fluxAgent = new FluxAgent('broadcast-no-callback', { domain: `http://localhost:${port}` });
        const connection: FluxAgentNetworkConnection = await fluxAgent.connect('anything');

        expect(await rejectionOf(connection.joinBroadcast('cam'))).toContain('Not authorized');
        expect(await connection.joinChannel('still-works')).toBeDefined();
    }, 20_000);
});
