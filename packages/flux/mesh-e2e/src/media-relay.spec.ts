/**
 * The Media Relay over WebSockets (ADR-0006, FLUX-25): the Mesh gives each
 * Member a single-use ticket for the Relay, and Frames flow from the
 * Broadcaster to the Receivers through it.
 */
import {
    FluxAuthority,
    type FluxAuthorityNetworkConnection,
} from '@persistica/flux-authority';
import {
    type FluxAgentNetworkConnection,
    type FluxBroadcast,
    type IMediaFrame,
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
import { MediaRelay } from '@flux/relay';
import {
    generateRandomSafePort,
    seedNetworkTokens,
} from '@flux/mesh/test/setup/infrastructure';
import { waitFor } from './reconnect-helpers';
import { spawnMesh } from './fixtures/spawn-mesh';

const NETWORK_ID: string = 'media-relay';
const NETWORK_ACCESS_TOKEN: string = 'media-relay-network-access-token';
const RELAY_SECRET: string = 'media-relay-e2e-secret';

const frame = (
    track: IMediaFrame['track'],
    keyframe: boolean,
    timestamp: number,
): IMediaFrame => ({ track, keyframe, timestamp, data: new Uint8Array([timestamp % 256, 7, 7, 7]) });

describe('Media Relay over WebSockets', () => {
    const meshPort: number = generateRandomSafePort();
    // The port the system gives the first Relay; a restart takes it again.
    let relayPort: number;
    const agents: FluxAgent[] = [];
    let mesh: Subprocess;
    let relay: MediaRelay;
    let fluxAuthority: FluxAuthority;
    let authority: FluxAuthorityNetworkConnection;
    let nameCounter: number = 0;
    // Set to make the Authority refuse every Receiver.
    let refuseViewers: boolean = false;

    /** Its identification picks the role: `camera` broadcasts, `viewer` receives. */
    const connect = async (
        identification: 'camera' | 'viewer',
        secretKey: string | undefined,
    ): Promise<FluxAgentNetworkConnection> => {
        const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${meshPort}`, secretKey });
        agents.push(agent);

        return agent.connect(identification);
    };

    /** A new Broadcast, a Receiver and a Broadcaster, both with a path to the Relay. */
    const setupBroadcast = async (
        secretKey: string | undefined,
    ): Promise<{ sender: FluxBroadcast; receiver: FluxBroadcast; received: IMediaFrame[]; }> => {
        const name: string = `cam-${++nameCounter}`;
        await authority.createBroadcast(name);

        const receiver: FluxBroadcast = await (await connect('viewer', secretKey)).joinBroadcast(name);
        const sender: FluxBroadcast = await (await connect('camera', secretKey)).joinBroadcast(name);
        const received: IMediaFrame[] = [];
        receiver.on('frame', (received_: IMediaFrame) => received.push(received_));

        await waitFor(() => (sender.path === 'websocket') && (receiver.path === 'websocket'), 3_000, 'both paths to the Relay');

        return { sender, receiver, received };
    };

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

        relay = new MediaRelay({ port: 0, secret: RELAY_SECRET });
        relayPort = relay.port;
        process.env['FLUX_MEDIA_RELAY_URL'] = `ws://localhost:${relayPort}`;
        process.env['FLUX_MEDIA_RELAY_SECRET'] = RELAY_SECRET;
        mesh = await spawnMesh(meshPort, undefined);
        delete process.env['FLUX_MEDIA_RELAY_URL'];
        delete process.env['FLUX_MEDIA_RELAY_SECRET'];

        fluxAuthority = new FluxAuthority(NETWORK_ID, { domain: `http://localhost:${meshPort}` });
        authority = await fluxAuthority.registerAuthority({
            networkAccessToken: NETWORK_ACCESS_TOKEN,
            authorizeAgentConnection: (identification: string): Promise<string> => Promise.resolve(identification),
            authorizeChannelAccess: (): Promise<boolean> => Promise.resolve(true),
            authorizeBroadcastAccess: (_name: string, identification: string) => Promise.resolve(identification === 'camera' ? 'broadcaster' : !refuseViewers && 'receiver'),
        });
    }, 30_000);

    afterEach(() => {
        refuseViewers = false;
        for (const agent of agents.splice(0)) {
            agent.disconnect();
        }
    });

    afterAll(async () => {
        fluxAuthority.disconnect();
        mesh.kill('SIGTERM');
        await mesh.exited;
        await relay.stop();
    });

    it('sends Frames and Track codecs from the Broadcaster to a Receiver, unchanged', async () => {
        const { sender, receiver, received } = await setupBroadcast(undefined);
        const codecs: unknown[] = [];
        receiver.on('tracks', (tracks: unknown) => codecs.push(tracks));

        sender.setTracks({ main: 'avc1.640028', audio: 'opus' });
        const sent: IMediaFrame[] = [frame('main', true, 1_000), frame('audio', true, 1_100), frame('main', false, 34_000)];
        for (const sent_ of sent) {
            sender.sendFrame(sent_);
        }

        await waitFor(() => received.length === 3, 3_000, 'three Frames at the Receiver');
        expect(received).toEqual(sent);
        expect(codecs).toEqual([{ main: 'avc1.640028', audio: 'opus' }]);
        expect(receiver.tracks).toEqual({ main: 'avc1.640028', audio: 'opus' });
    }, 15_000);

    it('encrypts the payload end to end with the secretKey', async () => {
        const { sender, received } = await setupBroadcast('farm-secret');

        sender.sendFrame(frame('main', true, 1));
        sender.sendFrame(frame('main', false, 2));

        await waitFor(() => received.length === 2, 3_000, 'two Frames at the Receiver');
        expect(received.map((received_) => received_.data)).toEqual([frame('main', true, 1).data, frame('main', false, 2).data]);
    }, 15_000);

    it('gives the Broadcaster role only to the Broadcaster', async () => {
        const { receiver } = await setupBroadcast(undefined);

        expect(() => receiver.sendFrame(frame('main', true, 1))).toThrow('sendFrame is for the Broadcaster only');
    }, 15_000);

    it('removes the old Broadcaster when a newer one takes the seat', async () => {
        const { sender, receiver, received } = await setupBroadcast(undefined);
        const removed: string[] = [];
        sender.on('removed', (reason: string) => removed.push(reason));

        const newer: FluxBroadcast = await (await connect('camera', undefined)).joinBroadcast(receiver.name);
        await waitFor(() => newer.path === 'websocket', 3_000, 'the newer Broadcaster on the Relay');
        await waitFor(() => removed.length === 1, 3_000, 'the old Broadcaster to be removed');

        newer.sendFrame(frame('main', true, 5));
        await waitFor(() => received.length === 1, 3_000, 'the newer Frame at the Receiver');
        expect(received[0]?.timestamp).toBe(5);
        expect(sender.path).toBeUndefined();
    }, 15_000);

    it('connects again with a new ticket after the Relay restarts', async () => {
        const { sender, receiver, received } = await setupBroadcast(undefined);

        await relay.stop();
        await waitFor(() => (sender.path === undefined) && (receiver.path === undefined), 3_000, 'both paths to close');
        relay = new MediaRelay({ port: relayPort, secret: RELAY_SECRET });

        await waitFor(() => (sender.path === 'websocket') && (receiver.path === 'websocket'), 5_000, 'both paths again');
        sender.sendFrame(frame('main', true, 9));
        await waitFor(() => received.length === 1, 3_000, 'a Frame after the restart');
    }, 20_000);

    /** Stops the Relay, runs `whileDown`, and starts it again on the same port. */
    const restartRelay = async (
        whileDown: () => Promise<void>,
    ): Promise<void> => {
        await relay.stop();
        await whileDown();
        relay = new MediaRelay({ port: relayPort, secret: RELAY_SECRET });
    };

    it('drops a Receiver that the Authority refuses when it connects to the Relay again', async () => {
        const { receiver } = await setupBroadcast(undefined);
        const removed: string[] = [];
        receiver.on('removed', (reason: string) => removed.push(reason));

        await restartRelay(async () => {
            await waitFor(() => receiver.path === undefined, 3_000, 'the path to close');
            refuseViewers = true;
        });

        await waitFor(() => removed.length === 1, 5_000, 'the Receiver to be removed');
        expect(removed).toEqual(['Not authorized']);
        expect(receiver.path).toBeUndefined();
    }, 20_000);

    it('keeps the seat with a newer Broadcaster when the old one connects to the Relay again', async () => {
        const { sender, receiver, received } = await setupBroadcast(undefined);
        const removed: string[] = [];
        sender.on('removed', (reason: string) => removed.push(reason));
        let newer: FluxBroadcast | undefined;

        await restartRelay(async () => {
            await waitFor(() => sender.path === undefined, 3_000, 'the path to close');
            newer = await (await connect('camera', undefined)).joinBroadcast(receiver.name);
        });

        await waitFor(() => (removed.length === 1) && (newer?.path === 'websocket'), 5_000, 'the old Broadcaster removed, the newer one on the Relay');
        expect(removed).toEqual(['Seat taken']);

        // The newer one stays: its Frames still arrive.
        await Bun.sleep(1_500);
        newer?.sendFrame(frame('main', true, 7));
        await waitFor(() => received.some((received_) => received_.timestamp === 7), 3_000, 'the newer Frame at the Receiver');
    }, 20_000);

    it('closes the path to the Relay when the Agent disconnects', async () => {
        const name: string = `cam-${++nameCounter}`;
        await authority.createBroadcast(name);
        const agent: FluxAgent = new FluxAgent(NETWORK_ID, { domain: `http://localhost:${meshPort}` });
        const receiver: FluxBroadcast = await (await agent.connect('viewer')).joinBroadcast(name);
        await waitFor(() => receiver.path === 'websocket', 3_000, 'the path to the Relay');

        agent.disconnect();

        await waitFor(() => receiver.path === undefined, 3_000, 'the path to close');
        await Bun.sleep(1_500);
        expect(receiver.path).toBeUndefined();
    }, 15_000);
});
