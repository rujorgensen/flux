/**
 * The Media Relay (ADR-0006): the Mesh gives each Member a single-use ticket
 * for the Relay, and Frames flow from the Broadcaster to the Receivers through
 * it. Over WebSockets (FLUX-25), and over WebRTC data channels where the
 * Agent has `RTCPeerConnection` (FLUX-26).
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
import { RedisClient, type Subprocess } from 'bun';
import { installPolyfill } from 'werift/polyfill';
import {
    type IRtspBridge,
    startRtspBridge,
} from '@persistica/flux-rtsp';
import { type IMediaRelayOptions, MediaRelay } from '@flux/relay';
import type { IBroadcastStats } from '@flux/shared/media';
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

describe('Media Relay', () => {
    const meshPort: number = generateRandomSafePort();
    // The port the system gives the first Relay; a restart takes it again.
    let relayPort: number;
    const agents: FluxAgent[] = [];
    let mesh: Subprocess;
    let relay: MediaRelay;
    // WebRTC is on, but the Agents use it only in the WebRTC tests, where
    // `RTCPeerConnection` exists.
    const udpPort: number = 40_000 + Math.floor(Math.random() * 20_000);
    // What the Relay reported, newest last (FLUX-29).
    const reports: IBroadcastStats[][] = [];
    const relayOptions = (port: number): IMediaRelayOptions => ({
        port,
        secret: RELAY_SECRET,
        onStats: (stats: IBroadcastStats[]) => reports.push(stats),
        statsIntervalMs: 500,
        webrtc: { portRange: [udpPort, udpPort + 50], publicAddress: '127.0.0.1' },
    });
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

        await waitFor(() => !!sender.path && !!receiver.path, 3_000, 'both paths to the Relay');

        return { sender, receiver, received };
    };

    beforeAll(async () => {
        const redisURL: string = globalThis['infrastructureRedisURL']!;

        process.env.FLUX_MESH_REDIS_URL = redisURL;
        await seedNetworkTokens(redisURL, NETWORK_ID, [NETWORK_ACCESS_TOKEN]);

        relay = new MediaRelay(relayOptions(0));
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

    afterEach(async () => {
        refuseViewers = false;
        // FLUX-29: no limits, and no usage, outside the limits tests.
        const redis: RedisClient = new RedisClient(globalThis['infrastructureRedisURL']!);
        await redis.del(`networks/${NETWORK_ID}/broadcast-limits`, `networks/${NETWORK_ID}/broadcast-usage/${new Date().toISOString().slice(0, 7)}`);
        redis.close();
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

    // FLUX-27. ffmpeg reads a file here as it reads a camera's RTSP URL.
    it('publishes a camera stream through the RTSP bridge, unchanged and with its codecs', async () => {
        const { sender, receiver, received } = await setupBroadcast(undefined);
        const stream: string = new URL('../../rtsp/src/fixtures/h264-aac.mpegts', import.meta.url).pathname;
        const bridge: IRtspBridge = startRtspBridge({ broadcast: sender, main: stream, sub: stream, onError: () => undefined });

        try {
            const main = (): IMediaFrame[] => received.filter((f: IMediaFrame): boolean => f.track === 'main');

            await waitFor(() => main().length >= 20 && received.some((f: IMediaFrame): boolean => f.track === 'audio'), 10_000, 'the main and audio Frames of the file');
            expect(receiver.tracks).toEqual({ main: 'avc1.4d400a', sub: 'avc1.4d400a', audio: 'mp4a.40.2' });
            expect(main()[0].keyframe).toBe(true);
            // An Annex B access unit, as ffmpeg wrote it: a 3- or 4-byte start code.
            expect(['0,0,1', '0,0,0']).toContain([...main()[0].data.subarray(0, 3)].join());
            expect(main().filter((f: IMediaFrame): boolean => f.keyframe).length).toBeGreaterThanOrEqual(2);
            // ADTS: each audio Frame starts with its sync word.
            expect(received.find((f: IMediaFrame): boolean => f.track === 'audio')!.data[0]).toBe(0xff);
        } finally {
            bridge.stop();
        }
    }, 20_000);

    // FLUX-29: the Portal shows these, and the counters are the metering.
    it('reports the sender, the receivers and the counters of each Broadcast', async () => {
        const { sender, received } = await setupBroadcast(undefined);
        const name: string = `cam-${nameCounter}`;

        sender.setTracks({ main: 'avc1.640028' });
        sender.sendFrame(frame('main', true, 1));
        sender.sendFrame(frame('main', false, 2));
        await waitFor(() => received.length === 2, 3_000, 'two Frames at the Receiver');

        const reportOf = (): IBroadcastStats | undefined => reports.at(-1)?.find((s: IBroadcastStats): boolean => s.broadcast === name);
        await waitFor(() => (reports.flat().filter((s: IBroadcastStats): boolean => s.broadcast === name).reduce((n: number, s: IBroadcastStats): number => n + s.egressBytes, 0) > 0) && !!reportOf(), 3_000, 'a report with egress');

        const stats: IBroadcastStats = reportOf()!;
        expect(stats.networkId).toBe(NETWORK_ID);
        expect(stats.broadcaster?.path).toBe('websocket');
        expect(stats.receivers).toEqual([expect.objectContaining({ path: 'websocket', track: 'main', dropped: 0 })]);
        expect(stats.receiverSeconds).toBe(0.5);
        // Each Frame went once to the Relay and once to the Receiver, header included.
        const egress: number = reports.flat().filter((s: IBroadcastStats): boolean => s.broadcast === name).reduce((n: number, s: IBroadcastStats): number => n + s.egressBytes, 0);
        expect(egress).toBeGreaterThan(2 * 4);
    }, 15_000);

    // FLUX-29. The Portal writes these from the network's subscription.
    describe('limits', () => {
        const setLimits = async (fields: Record<string, string>, egressBytes?: number): Promise<void> => {
            const redis: RedisClient = new RedisClient(globalThis['infrastructureRedisURL']!);
            await redis.hset(`networks/${NETWORK_ID}/broadcast-limits`, fields);
            if (egressBytes !== undefined) {
                await redis.hset(`networks/${NETWORK_ID}/broadcast-usage/${new Date().toISOString().slice(0, 7)}`, { egressBytes: String(egressBytes) });
            }
            redis.close();
        };
        /** The error message of a promise that must fail. */
        const failureOf = (promise: Promise<unknown>): Promise<string> => promise.then(
            () => 'resolved',
            (error: unknown) => error instanceof Error ? error.message : String(error),
        );
        const newBroadcast = async (): Promise<string> => {
            const name: string = `cam-${++nameCounter}`;
            await authority.createBroadcast(name);

            return name;
        };

        it('refuses a Receiver over the receivers per Broadcast', async () => {
            await setLimits({ receiversPerBroadcast: '1' });
            const name: string = await newBroadcast();

            await (await connect('viewer', undefined)).joinBroadcast(name);
            expect(await failureOf((await connect('viewer', undefined)).joinBroadcast(name))).toBe('Receiver limit reached');
        }, 15_000);

        it('refuses a Broadcaster over the live Broadcasts', async () => {
            await setLimits({ liveBroadcasts: '1' });
            const first: string = await newBroadcast();
            const second: string = await newBroadcast();

            await (await connect('camera', undefined)).joinBroadcast(first);
            expect(await failureOf((await connect('camera', undefined)).joinBroadcast(second))).toBe('Live Broadcast limit reached');
        }, 15_000);

        it('refuses a Broadcaster when the transfer quota of the month is used', async () => {
            await setLimits({ transferBytesPerMonth: '1000' }, 1_000);
            const name: string = await newBroadcast();

            expect(await failureOf((await connect('camera', undefined)).joinBroadcast(name))).toBe('Transfer quota reached');
            // Receivers may still join; the Broadcast just cannot go live.
            await (await connect('viewer', undefined)).joinBroadcast(name);
        }, 15_000);

        it('drops the main Track over the ingest bitrate and gives Receivers the sub Track', async () => {
            // 8 kbit/s is 1 kB/s; the camera sends 2 kB of main every 100 ms.
            await setLimits({ ingestKbps: '8' });
            const { sender, received } = await setupBroadcast(undefined);
            const name: string = `cam-${nameCounter}`;
            const big = (track: IMediaFrame['track'], keyframe: boolean, timestamp: number): IMediaFrame => ({ track, keyframe, timestamp, data: new Uint8Array(2_000) });

            for (let i: number = 0; i < 35; i++) {
                sender.sendFrame(big('main', i % 5 === 0, i));
                sender.sendFrame(frame('sub', i % 5 === 0, i));
                await Bun.sleep(100);
            }

            // Main at first, then sub once the 2 s window is over the limit.
            expect(received.some((f: IMediaFrame): boolean => f.track === 'main')).toBe(true);
            expect(received.some((f: IMediaFrame): boolean => f.track === 'sub')).toBe(true);
            expect(received.at(-1)?.track).toBe('sub');
            await waitFor(() => reports.at(-1)?.find((s: IBroadcastStats): boolean => s.broadcast === name)?.broadcaster?.mainDropped === true, 3_000, 'a report with the main Track dropped');
        }, 20_000);
    });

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
        relay = new MediaRelay(relayOptions(relayPort));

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
        relay = new MediaRelay(relayOptions(relayPort));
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

    describe('over WebRTC', () => {
        let uninstall: () => void;

        beforeAll(() => {
            // What a Bun Agent does to get WebRTC. No STUN: the Relay is on localhost.
            uninstall = installPolyfill({ mediaRegister: [], peerConnectionConfig: { iceUseDefaultStunServer: false } });
        });

        afterAll(() => uninstall());

        it('moves the Frames to a data channel, and splits a large keyframe into chunks', async () => {
            const { sender, receiver, received } = await setupBroadcast(undefined);
            await waitFor(() => (sender.path === 'webrtc') && (receiver.path === 'webrtc'), 5_000, 'both paths on WebRTC');

            const keyframe: IMediaFrame = { track: 'main', keyframe: true, timestamp: 1, data: new Uint8Array(1_000_000).map((_, i: number) => i % 251) };
            const sent: IMediaFrame[] = [keyframe, frame('audio', true, 2), frame('main', false, 3)];
            for (const sent_ of sent) {
                sender.sendFrame(sent_);
            }

            await waitFor(() => received.length === 3, 5_000, 'three Frames at the Receiver');
            expect(received).toEqual(sent);
        }, 20_000);

        it('falls back to the WebSocket when the data channel fails, and moves back to WebRTC later', async () => {
            const { sender, receiver, received } = await setupBroadcast(undefined);
            await waitFor(() => (sender.path === 'webrtc') && (receiver.path === 'webrtc'), 5_000, 'both paths on WebRTC');

            // As a lost network path would.
            (receiver as unknown as { rtc: { pc: RTCPeerConnection; }; }).rtc.pc.close();
            await waitFor(() => receiver.path === 'websocket', 3_000, 'the Receiver back on the WebSocket');

            sender.sendFrame(frame('main', true, 11));
            await waitFor(() => received.some((received_) => received_.timestamp === 11), 3_000, 'a Frame over the WebSocket');

            await waitFor(() => receiver.path === 'webrtc', 10_000, 'the Receiver on WebRTC again');
            sender.sendFrame(frame('main', false, 12));
            await waitFor(() => received.some((received_) => received_.timestamp === 12), 3_000, 'a Frame over WebRTC again');
        }, 30_000);

        // FLUX-28. Both Agents run on this host, so their host candidates connect, as on a LAN.
        it('moves a Receiver on the LAN to the Broadcaster directly, and back to the Relay when that path fails', async () => {
            const { sender, receiver, received } = await setupBroadcast(undefined);
            const name: string = `cam-${nameCounter}`;
            const paths: (string | undefined)[] = [];
            receiver.on('path', (path) => paths.push(path));
            sender.setTracks({ main: 'avc1.42001e' });

            // A camera: 20 Frames a second, a keyframe each second.
            let timestamp: number = 0;
            const camera: ReturnType<typeof setInterval> = setInterval(() => {
                sender.sendFrame(frame('main', timestamp % 20 === 0, timestamp));
                timestamp++;
            }, 50);

            try {
                await waitFor(() => receiver.path === 'lan', 10_000, 'the Receiver on the LAN path');
                await waitFor(() => reports.at(-1)?.find((s: IBroadcastStats): boolean => s.broadcast === name)?.receivers[0]?.path === 'lan', 3_000, 'a report with the Receiver on the LAN');

                const onLan: number = received.length;
                await waitFor(() => received.length >= onLan + 10, 3_000, 'Frames over the LAN');

                // As a lost LAN path would.
                (receiver as unknown as { lan: { pc: RTCPeerConnection; }; }).lan.pc.close();
                await waitFor(() => (receiver.path === 'webrtc') || (receiver.path === 'websocket'), 3_000, 'the Receiver back on the Relay');

                const sentAtFallback: number = timestamp;
                await waitFor(() => received.some((f: IMediaFrame): boolean => f.timestamp === sentAtFallback + 10), 3_000, 'Frames from the Relay again');
            } finally {
                clearInterval(camera);
            }

            const timestamps: number[] = received.map((f: IMediaFrame): number => f.timestamp);
            // No Frame twice, none out of order.
            expect(timestamps).toEqual([...timestamps].sort((a: number, b: number) => a - b));
            expect(new Set(timestamps).size).toBe(timestamps.length);
            // From the switch to the LAN on, no Frame is lost: the moves happen at keyframes.
            const first: number = timestamps.find((t: number): boolean => t % 20 === 0) ?? 0;
            const last: number = timestamps.at(-1) ?? 0;
            expect(timestamps.filter((t: number): boolean => t >= first)).toEqual(Array.from({ length: last - first + 1 }, (_, i: number) => first + i));
            expect(paths).toContain('lan');
        }, 30_000);
    });
});
