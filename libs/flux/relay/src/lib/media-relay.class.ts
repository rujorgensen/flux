/**
 * The Media Relay (ADR-0006): fans the Frames of each Broadcast out from the
 * Broadcaster to the Receivers. A separate service, so video cannot starve
 * Messages of CPU or bandwidth. Flux is transport only: Frames pass through
 * unchanged, and the Relay reads only their clear-text header.
 *
 * Every Member first opens a WebSocket. The Mesh decides who may connect and
 * with which role, and says so in a signed, single-use ticket. The socket
 * then carries the WebRTC signaling: when the Relay has WebRTC, the Frames
 * move to a data channel over UDP, and back to the socket when the channel
 * closes. Everything else stays on the socket.
 */
import { type RTCDataChannel, RTCPeerConnection } from 'werift';
import {
    type IBroadcastStats,
    type IFrame,
    type ITrackStats,
    type TCongestion,
    type TMediaPathName,
    type TRelayMessage,
    type TTrack,
    type TTrackCodecs,
    type TVideoTrack,
    FrameChunker,
    FrameReassembler,
    KeyframeCache,
    ReceiverGate,
    decodeFrame,
    parseRelayMessage,
} from '@flux/shared/media';
import { PicoLogger } from '@utils/pico-logger';
import { type IVerifiedRelayTicket, verifyRelayTicketOrThrow } from './relay-ticket';

export interface IMediaRelayOptions {
    readonly port: number;
    /** Shared with the Mesh, which signs the tickets. */
    readonly secret: string;
    /** Without it, the Relay answers every offer with `rtc-unavailable`. */
    readonly webrtc?: IMediaRelayWebRtcOptions;
    /** Gets what the Relay measured on each Broadcast, every `statsIntervalMs` (FLUX-29). */
    readonly onStats?: (stats: IBroadcastStats[]) => void;
    /** Default 5 s. */
    readonly statsIntervalMs?: number;
}

export interface IMediaRelayWebRtcOptions {
    /** The UDP ports for ICE, open on the host. */
    readonly portRange: readonly [number, number];
    /** The address Members reach the Relay at, given as an ICE host candidate. */
    readonly publicAddress: string;
}

interface IRelayRtc {
    readonly pc: RTCPeerConnection;
    readonly chunker: FrameChunker;
    // Set while the data channel is open: the Frames go there.
    channel?: RTCDataChannel;
}

// The ticket of the socket. A renewal moves `issuedAt` and `expiresAt`.
interface IRelaySession extends Omit<IVerifiedRelayTicket, 'issuedAt' | 'expiresAt' | 'maxIngestKbps'> {
    issuedAt: number;
    expiresAt: number;
    maxIngestKbps?: number;
    rtc?: IRelayRtc;
}

type TRelaySocket = Bun.ServerWebSocket<IRelaySession>;

interface IReceiver {
    // Replaced when the Broadcaster changes, so each Track waits for a keyframe.
    gate: ReceiverGate;
    // The video Track the Receiver asked for. The gate may move it to sub when it is slow.
    wanted: TVideoTrack;
    lastCongestedAt: number;
    // Since the last stats.
    sentBytes: number;
    dropped: number;
    // LAN-direct (FLUX-28): the Frames come from the Broadcaster over the LAN,
    // so the Relay sends none. `lanKbps` is what the Broadcaster reports.
    paused: boolean;
    lanKbps: number;
}

interface IRelayBroadcast {
    readonly cache: KeyframeCache;
    readonly receivers: Map<TRelaySocket, IReceiver>;
    broadcaster?: TRelaySocket;
    // The newest Broadcaster ticket seen. An older one is refused: the seat
    // has moved since it was signed.
    broadcasterIssuedAt: number;
    // The last `tracks` message, for Receivers that join later.
    tracks?: string;
    // Since the last stats.
    egressBytes: number;
    readonly ingress: Map<TTrack, { bytes: number; frames: number; }>;
    // The main Track's ingest, measured against the Broadcaster's limit (FLUX-29).
    mainWindow: { startedAt: number; bytes: number; };
    // Over the limit: the main Track is dropped, and Receivers get sub.
    mainBlocked: boolean;
}

// A 4K keyframe is about 1 MB.
const MAX_FRAME_BYTES: number = 8 * 1024 * 1024;
// One keyframe interval of a 4K stream fits.
const MAX_CACHE_BYTES_PER_TRACK: number = 16 * 1024 * 1024;
// Above these, the Receiver's path cannot keep up: drop video, then audio too.
const CONGESTED_BYTES: number = 256 * 1024;
const SATURATED_BYTES: number = 1024 * 1024;
// The burst of cached Frames to a new Receiver may fill its buffer up to this.
// After that the gate drops video to the next keyframe, so no Frame is lost
// in the middle of a group.
const CATCH_UP_BYTES: number = 32 * 1024 * 1024;
// Above the worst case (the burst plus one Frame), so Bun never drops a send
// that the gate has admitted.
const BACKPRESSURE_LIMIT_BYTES: number = CATCH_UP_BYTES + (2 * MAX_FRAME_BYTES);
// A TCP socket hides a keyframe burst in the kernel's send buffer (4 MiB on
// Linux), so the WebSocket's buffered amount stays low. A data channel holds
// the same burst in werift: count only what is above this as congestion.
const RTC_SEND_BUFFER_BYTES: number = 4 * 1024 * 1024;
const EXPIRY_CHECK_MS: number = 5_000;
// A Receiver moved to sub goes back to main after this long without congestion.
const UPGRADE_AFTER_MS: number = 10_000;
const STATS_INTERVAL_MS: number = 5_000;
const INGEST_WINDOW_MS: number = 2_000;

const congestionOf = (
    bufferedBytes: number,
): TCongestion => {
    if (bufferedBytes > SATURATED_BYTES) {
        return 'saturated';
    }

    return bufferedBytes > CONGESTED_BYTES ? 'congested' : 'clear';
};

export class MediaRelay {

    private readonly broadcasts: Map<string, IRelayBroadcast> = new Map();
    // Ticket ID → expiry (seconds), to refuse a second use.
    private readonly usedTickets: Map<string, number> = new Map();
    private readonly server: Bun.Server<IRelaySession>;
    private readonly expiryTimer: ReturnType<typeof setInterval>;
    private readonly statsTimer: ReturnType<typeof setInterval> | undefined;

    constructor(
        private readonly _options: IMediaRelayOptions,
    ) {
        this.server = Bun.serve<IRelaySession>({
            port: this._options.port,
            fetch: (request: Request, server: Bun.Server<IRelaySession>): Response | undefined => this.upgrade(request, server),
            websocket: {
                maxPayloadLength: MAX_FRAME_BYTES,
                backpressureLimit: BACKPRESSURE_LIMIT_BYTES,
                // Bun pings idle sockets, so a dead Receiver is found.
                idleTimeout: 60,
                open: (ws: TRelaySocket): void => this.onOpen(ws),
                message: (ws: TRelaySocket, message: string | Buffer): void => this.onMessage(ws, message),
                close: (ws: TRelaySocket): void => this.onClose(ws),
            },
        });

        this.expiryTimer = setInterval(() => this.closeExpired(), EXPIRY_CHECK_MS);

        const onStats: ((stats: IBroadcastStats[]) => void) | undefined = this._options.onStats;
        if (onStats) {
            const intervalMs: number = this._options.statsIntervalMs ?? STATS_INTERVAL_MS;

            this.statsTimer = setInterval(() => onStats(this.takeStats(intervalMs)), intervalMs);
        }

        PicoLogger.log(`Media Relay on port ${this.server.port}`, 'relay');
    }

    public get port(): number {
        return this.server.port ?? this._options.port;
    }

    public stop(): Promise<void> {
        clearInterval(this.expiryTimer);
        clearInterval(this.statsTimer);

        return this.server.stop(true);
    }

    // ****************************************************************************
    // *** Connections
    // ****************************************************************************

    private upgrade(
        request: Request,
        server: Bun.Server<IRelaySession>,
    ): Response | undefined {
        const url: URL = new URL(request.url);

        if (url.pathname === '/health') {
            return new Response('ok');
        }

        let ticket: IVerifiedRelayTicket;
        try {
            ticket = verifyRelayTicketOrThrow(url.searchParams.get('ticket') ?? '', this._options.secret);
        } catch {
            return new Response('Invalid or expired ticket', { status: 401 });
        }

        this.forgetExpiredTickets();
        if (this.usedTickets.has(ticket.id)) {
            return new Response('Ticket already used', { status: 401 });
        }

        if (!server.upgrade(request, { data: { ...ticket } })) {
            return new Response('Expected a WebSocket upgrade', { status: 426 });
        }

        this.usedTickets.set(ticket.id, ticket.expiresAt);

        return undefined;
    }

    private onOpen(
        ws: TRelaySocket,
    ): void {
        const broadcast: IRelayBroadcast = this.broadcastOf(ws);

        if (ws.data.role === 'broadcaster') {
            if (ws.data.issuedAt < broadcast.broadcasterIssuedAt) {
                ws.close(4001, 'Replaced by a newer Broadcaster');

                return;
            }

            // The Mesh gave the seat to this socket, so an older one lost it.
            // The new encoder state starts with its own keyframe.
            const previous: TRelaySocket | undefined = broadcast.broadcaster;

            broadcast.broadcaster = ws;
            broadcast.broadcasterIssuedAt = ws.data.issuedAt;
            this.restart(broadcast);

            // Last: Bun runs the close handler inside `close()`, and it must
            // already see the new Broadcaster.
            previous?.close(4001, 'Replaced by a newer Broadcaster');

            return;
        }

        const receiver: IReceiver = { gate: new ReceiverGate(broadcast.mainBlocked ? 'sub' : 'main'), wanted: 'main', lastCongestedAt: 0, sentBytes: 0, dropped: 0, paused: false, lanKbps: 0 };
        broadcast.receivers.set(ws, receiver);

        if (broadcast.tracks) {
            ws.send(broadcast.tracks);
        }

        this.catchUp(ws, broadcast, receiver);
    }

    /** The Frames since the last keyframe, so the picture shows at once. */
    private catchUp(
        ws: TRelaySocket,
        broadcast: IRelayBroadcast,
        receiver: IReceiver,
    ): void {
        for (const frame of [...broadcast.cache.frames(receiver.gate.videoTrack), ...broadcast.cache.frames('audio')]) {
            if (receiver.gate.admit(frame, this.bufferedOf(ws) > CATCH_UP_BYTES ? 'saturated' : 'clear')) {
                this.sendFrame(ws, broadcast, receiver, frame.bytes);
            }
        }
    }

    private onMessage(
        ws: TRelaySocket,
        message: string | Buffer,
    ): void {
        const broadcast: IRelayBroadcast | undefined = this.broadcasts.get(this.keyOf(ws));

        if (!broadcast) {
            return;
        }

        if (typeof message === 'string') {
            this.onText(ws, broadcast, parseRelayMessage(message));

            return;
        }

        this.onFrameBytes(ws, broadcast, new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
    }

    /** A Frame from the socket or from the data channel. */
    private onFrameBytes(
        ws: TRelaySocket,
        broadcast: IRelayBroadcast,
        bytes: Uint8Array,
    ): void {
        if ((ws.data.role !== 'broadcaster') || (broadcast.broadcaster !== ws)) {
            ws.close(4003, 'Only the Broadcaster can send Frames');

            return;
        }

        let frame: IFrame;
        try {
            frame = decodeFrame(bytes);
        } catch (error) {
            PicoLogger.warn(`Dropped a malformed Frame on '${ws.data.broadcast}': ${error instanceof Error ? error.message : 'unknown'}`, 'relay');

            return;
        }

        const ingress: { bytes: number; frames: number; } = broadcast.ingress.get(frame.track) ?? { bytes: 0, frames: 0 };

        ingress.bytes += bytes.byteLength;
        ingress.frames++;
        broadcast.ingress.set(frame.track, ingress);

        if ((frame.track === 'main') && this.overIngestLimit(ws, broadcast, bytes.byteLength)) {
            return;
        }

        broadcast.cache.add(frame);
        this.fanOut(broadcast, frame);
    }

    private onText(
        ws: TRelaySocket,
        broadcast: IRelayBroadcast,
        message: TRelayMessage | undefined,
    ): void {
        if ((message?.type === 'tracks') && (broadcast.broadcaster === ws)) {
            broadcast.tracks = JSON.stringify(message);

            for (const receiver of broadcast.receivers.keys()) {
                receiver.send(broadcast.tracks);
            }

            return;
        }

        if (message?.type === 'ticket') {
            this.renew(ws, message.ticket);

            return;
        }

        if (message?.type === 'rtc-offer') {
            void this.answerOffer(ws, broadcast, message.sdp);

            return;
        }

        // LAN-direct signaling (FLUX-28), only between the Members of this Broadcast.
        if ((message?.type === 'lan-offer') && broadcast.receivers.has(ws)) {
            broadcast.broadcaster?.send(JSON.stringify({ ...message, from: ws.data.address }));

            return;
        }

        if ((message?.type === 'lan-answer') && (broadcast.broadcaster === ws)) {
            for (const member of broadcast.receivers.keys()) {
                if (member.data.address === message.to) {
                    member.send(JSON.stringify(message));
                }
            }

            return;
        }

        if ((message?.type === 'lan-stats') && (broadcast.broadcaster === ws)) {
            const kbpsOf: Map<string, number> = new Map(message.receivers.map((r) => [r.address, r.kbps]));

            for (const [member, receiver] of broadcast.receivers) {
                receiver.lanKbps = kbpsOf.get(member.data.address) ?? 0;
            }

            return;
        }

        const receiver: IReceiver | undefined = broadcast.receivers.get(ws);

        // Frames sent since the channel died are lost: start again at the last keyframe.
        if ((message?.type === 'rtc-closed') && receiver && ws.data.rtc) {
            this.closeRtc(ws);
            if (!receiver.paused) {
                receiver.gate = new ReceiverGate(broadcast.mainBlocked ? 'sub' : receiver.wanted);
                this.catchUp(ws, broadcast, receiver);
            }

            return;
        }

        if ((message?.type === 'relay-pause') && receiver && (message.paused !== receiver.paused)) {
            receiver.paused = message.paused;

            if (!message.paused) {
                // Back from the LAN: start again at the last keyframe.
                receiver.gate = new ReceiverGate(broadcast.mainBlocked ? 'sub' : receiver.wanted);
                this.catchUp(ws, broadcast, receiver);
            }

            return;
        }

        if ((message?.type === 'video-track') && receiver) {
            receiver.wanted = message.track;
            receiver.gate.requestVideoTrack(message.track);
        }
    }

    private onClose(
        ws: TRelaySocket,
    ): void {
        this.closeRtc(ws);

        const key: string = this.keyOf(ws);
        const broadcast: IRelayBroadcast | undefined = this.broadcasts.get(key);

        if (!broadcast) {
            return;
        }

        if (broadcast.broadcaster === ws) {
            // The sender went offline: its keyframes are useless to the next one.
            broadcast.broadcaster = undefined;
            this.restart(broadcast);
        }

        broadcast.receivers.delete(ws);

        if (!broadcast.broadcaster && (broadcast.receivers.size === 0)) {
            this.broadcasts.delete(key);
        }
    }

    // ****************************************************************************
    // *** Internal Helpers
    // ****************************************************************************

    private fanOut(
        broadcast: IRelayBroadcast,
        frame: IFrame,
    ): void {
        const now: number = Date.now();

        for (const [ws, receiver] of broadcast.receivers) {
            if (receiver.paused) {
                continue;
            }

            const congestion: TCongestion = congestionOf(this.bufferedOf(ws));

            if (congestion !== 'clear') {
                receiver.lastCongestedAt = now;
            } else if (!broadcast.mainBlocked && (receiver.wanted === 'main') && (receiver.gate.videoTrack === 'sub') && ((now - receiver.lastCongestedAt) > UPGRADE_AFTER_MS)) {
                receiver.gate.requestVideoTrack('main');
            }

            // A Frame of a Track the Receiver does not get is not a drop.
            const itsTrack: boolean = (frame.track === 'audio') || (frame.track === receiver.gate.videoTrack);

            if (receiver.gate.admit(frame, congestion)) {
                this.sendFrame(ws, broadcast, receiver, frame.bytes);
            } else if (itsTrack) {
                receiver.dropped++;
            }
        }
    }

    /**
     * Measures the main Track against the Broadcaster's ingest limit, and
     * returns true while it is over: the Relay then drops the main Track and
     * moves the Receivers to sub, which keeps going with audio.
     */
    private overIngestLimit(
        ws: TRelaySocket,
        broadcast: IRelayBroadcast,
        bytes: number,
    ): boolean {
        const max: number | undefined = ws.data.maxIngestKbps;
        const now: number = Date.now();

        broadcast.mainWindow.bytes += bytes;

        const elapsed: number = now - broadcast.mainWindow.startedAt;

        if (elapsed >= INGEST_WINDOW_MS) {
            // Bytes per millisecond times 8 is kbit/s.
            const blocked: boolean = (max !== undefined) && ((broadcast.mainWindow.bytes * 8 / elapsed) > max);

            if (blocked && !broadcast.mainBlocked) {
                PicoLogger.log(`The main Track of '${ws.data.broadcast}' is over ${max} kbit/s: Receivers get sub`, 'relay');
                for (const receiver of broadcast.receivers.values()) {
                    receiver.gate.requestVideoTrack('sub');
                }
            }

            broadcast.mainBlocked = blocked;
            broadcast.mainWindow = { startedAt: now, bytes: 0 };
        }

        return broadcast.mainBlocked;
    }

    private sendFrame(
        ws: TRelaySocket,
        broadcast: IRelayBroadcast,
        receiver: IReceiver,
        bytes: Uint8Array,
    ): void {
        broadcast.egressBytes += bytes.byteLength;
        receiver.sentBytes += bytes.byteLength;

        const rtc: IRelayRtc | undefined = ws.data.rtc;

        if (!rtc?.channel) {
            ws.send(bytes);

            return;
        }

        for (const chunk of rtc.chunker.chunk(bytes)) {
            rtc.channel.send(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        }
    }

    private bufferedOf(
        ws: TRelaySocket,
    ): number {
        const channel: RTCDataChannel | undefined = ws.data.rtc?.channel;

        return channel ? Math.max(0, channel.bufferedAmount - RTC_SEND_BUFFER_BYTES) : ws.getBufferedAmount();
    }

    // ****************************************************************************
    // *** WebRTC
    // ****************************************************************************

    /** Non-trickle: the offer and the answer hold all ICE candidates. */
    private async answerOffer(
        ws: TRelaySocket,
        broadcast: IRelayBroadcast,
        sdp: string,
    ): Promise<void> {
        const webrtc: IMediaRelayWebRtcOptions | undefined = this._options.webrtc;

        if (!webrtc) {
            ws.send(JSON.stringify({ type: 'rtc-unavailable' }));

            return;
        }

        // A new offer replaces the last connection of the socket.
        this.closeRtc(ws);

        const rtc: IRelayRtc = {
            pc: new RTCPeerConnection({
                icePortRange: [webrtc.portRange[0], webrtc.portRange[1]],
                iceAdditionalHostAddresses: [webrtc.publicAddress],
                // The Member's checks reach the public address: no STUN needed.
                iceUseDefaultStunServer: false,
            }),
            chunker: new FrameChunker(),
        };
        ws.data.rtc = rtc;

        rtc.pc.onDataChannel.subscribe((channel: RTCDataChannel) => {
            const reassembler: FrameReassembler = new FrameReassembler();
            const useChannel = (state: string): void => {
                if (ws.data.rtc !== rtc) {
                    return;
                }

                if (state === 'open') {
                    rtc.channel = channel;
                } else if (state === 'closed') {
                    this.closeRtc(ws, rtc);
                }
            };

            useChannel(channel.readyState);
            channel.stateChanged.subscribe(useChannel);
            channel.onMessage.subscribe((data: string | Buffer) => {
                if ((ws.data.rtc !== rtc) || (typeof data === 'string')) {
                    return;
                }

                const bytes: Uint8Array | undefined = reassembler.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));

                if (bytes) {
                    this.onFrameBytes(ws, broadcast, bytes);
                }
            });
        });

        rtc.pc.connectionStateChange.subscribe((state: string) => {
            if ((state === 'failed') || (state === 'closed')) {
                this.closeRtc(ws, rtc);
            }
        });

        try {
            await rtc.pc.setRemoteDescription({ type: 'offer', sdp });
            await rtc.pc.setLocalDescription(await rtc.pc.createAnswer());
        } catch (error) {
            PicoLogger.warn(`Could not answer a WebRTC offer on '${ws.data.broadcast}': ${error instanceof Error ? error.message : 'unknown'}`, 'relay');
            this.closeRtc(ws, rtc);

            return;
        }

        if ((ws.data.rtc === rtc) && rtc.pc.localDescription) {
            ws.send(JSON.stringify({ type: 'rtc-answer', sdp: rtc.pc.localDescription.sdp }));
        }
    }

    /** The Frames go back to the socket. With `rtc`, only if it is still the current one. */
    private closeRtc(
        ws: TRelaySocket,
        rtc: IRelayRtc | undefined = ws.data.rtc,
    ): void {
        if (!rtc || (ws.data.rtc !== rtc)) {
            return;
        }

        ws.data.rtc = undefined;
        void rtc.pc.close().catch(() => undefined);
    }

    private broadcastOf(
        ws: TRelaySocket,
    ): IRelayBroadcast {
        const key: string = this.keyOf(ws);
        let broadcast: IRelayBroadcast | undefined = this.broadcasts.get(key);

        if (!broadcast) {
            broadcast = { cache: new KeyframeCache(MAX_CACHE_BYTES_PER_TRACK), receivers: new Map(), broadcasterIssuedAt: 0, egressBytes: 0, ingress: new Map(), mainWindow: { startedAt: Date.now(), bytes: 0 }, mainBlocked: false };
            this.broadcasts.set(key, broadcast);
        }

        return broadcast;
    }

    private keyOf(
        ws: TRelaySocket,
    ): string {
        return `${ws.data.networkId}/${ws.data.broadcast}`;
    }

    /** What each Broadcast did since the last call, and resets the counters. */
    private takeStats(
        intervalMs: number,
    ): IBroadcastStats[] {
        const seconds: number = intervalMs / 1_000;
        const kbps = (bytes: number): number => Math.round(bytes * 8 / seconds / 1_000);
        const pathOf = (ws: TRelaySocket): TMediaPathName => ws.data.rtc?.channel ? 'webrtc' : 'websocket';
        const at: string = new Date().toISOString();

        return [...this.broadcasts.values()].map((broadcast: IRelayBroadcast): IBroadcastStats => {
            const anyMember: TRelaySocket = (broadcast.broadcaster ?? broadcast.receivers.keys().next().value)!;
            const tracks: Partial<Record<TTrack, ITrackStats>> = {};
            const announced: TRelayMessage | undefined = broadcast.tracks ? parseRelayMessage(broadcast.tracks) : undefined;
            const codecs: TTrackCodecs = announced?.type === 'tracks' ? announced.tracks : {};

            for (const [track, ingress] of broadcast.ingress) {
                tracks[track] = { codec: codecs[track], kbps: kbps(ingress.bytes), fps: Math.round(ingress.frames / seconds * 10) / 10 };
            }

            const stats: IBroadcastStats = {
                networkId: anyMember.data.networkId,
                broadcast: anyMember.data.broadcast,
                at,
                broadcaster: broadcast.broadcaster
                    ? { address: broadcast.broadcaster.data.address, path: pathOf(broadcast.broadcaster), tracks, mainDropped: broadcast.mainBlocked }
                    : undefined,
                receivers: [...broadcast.receivers].map(([ws, receiver]: [TRelaySocket, IReceiver]) => ({
                    address: ws.data.address,
                    // LAN-direct: self-reported by the Broadcaster, for display only.
                    path: receiver.paused ? 'lan' : pathOf(ws),
                    track: receiver.gate.videoTrack,
                    kbps: receiver.paused ? receiver.lanKbps : kbps(receiver.sentBytes),
                    dropped: receiver.dropped,
                })),
                egressBytes: broadcast.egressBytes,
                // A Receiver on the LAN costs the Relay nothing: not billed.
                receiverSeconds: [...broadcast.receivers.values()].filter((receiver: IReceiver): boolean => !receiver.paused).length * seconds,
                cacheByteSeconds: broadcast.cache.bytes * seconds,
            };

            broadcast.egressBytes = 0;
            broadcast.ingress.clear();
            for (const receiver of broadcast.receivers.values()) {
                receiver.sentBytes = 0;
                receiver.dropped = 0;
            }

            return stats;
        });
    }

    /** A new Broadcaster, or none: its Frames do not follow the last ones. */
    private restart(
        broadcast: IRelayBroadcast,
    ): void {
        broadcast.cache.clear();
        broadcast.tracks = undefined;
        broadcast.mainBlocked = false;
        broadcast.mainWindow = { startedAt: Date.now(), bytes: 0 };

        for (const receiver of broadcast.receivers.values()) {
            receiver.gate = new ReceiverGate(receiver.wanted);
        }
    }

    /** Takes a new ticket for the same Member, so the socket lives on. */
    private renew(
        ws: TRelaySocket,
        token: string,
    ): void {
        let ticket: IVerifiedRelayTicket;
        try {
            ticket = verifyRelayTicketOrThrow(token, this._options.secret);
        } catch {
            return;
        }

        const { networkId, broadcast, role, address } = ws.data;

        if (this.usedTickets.has(ticket.id) || (ticket.networkId !== networkId) || (ticket.broadcast !== broadcast) || (ticket.role !== role) || (ticket.address !== address)) {
            return;
        }

        this.usedTickets.set(ticket.id, ticket.expiresAt);
        ws.data.issuedAt = ticket.issuedAt;
        ws.data.expiresAt = ticket.expiresAt;
        // The network's subscription may have changed.
        ws.data.maxIngestKbps = ticket.maxIngestKbps;

        const relayBroadcast: IRelayBroadcast | undefined = this.broadcasts.get(this.keyOf(ws));
        if (relayBroadcast && (relayBroadcast.broadcaster === ws)) {
            relayBroadcast.broadcasterIssuedAt = Math.max(relayBroadcast.broadcasterIssuedAt, ticket.issuedAt);
        }
    }

    /** A socket whose ticket was not renewed may have lost its access on the Mesh. */
    private closeExpired(): void {
        const nowSeconds: number = Date.now() / 1_000;

        for (const broadcast of this.broadcasts.values()) {
            for (const ws of [broadcast.broadcaster, ...broadcast.receivers.keys()]) {
                if (ws && (ws.data.expiresAt < nowSeconds)) {
                    ws.close(4002, 'Ticket expired');
                }
            }
        }
    }

    private forgetExpiredTickets(): void {
        const nowSeconds: number = Date.now() / 1_000;

        for (const [id, expiresAt] of this.usedTickets) {
            if (expiresAt < nowSeconds) {
                this.usedTickets.delete(id);
            }
        }
    }
}
