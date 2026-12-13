/**
 * The Media Relay (ADR-0006): fans the Frames of each Broadcast out from the
 * Broadcaster to the Receivers. A separate service, so video cannot starve
 * Messages of CPU or bandwidth. Flux is transport only: Frames pass through
 * unchanged, and the Relay reads only their clear-text header.
 *
 * This is the WebSocket transport. The Mesh decides who may connect and with
 * which role, and says so in a signed, single-use ticket.
 */
import {
    type IFrame,
    type TCongestion,
    type TRelayMessage,
    type TVideoTrack,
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
}

// The ticket of the socket. A renewal moves `issuedAt` and `expiresAt`.
interface IRelaySession extends Omit<IVerifiedRelayTicket, 'issuedAt' | 'expiresAt'> {
    issuedAt: number;
    expiresAt: number;
}

type TRelaySocket = Bun.ServerWebSocket<IRelaySession>;

interface IReceiver {
    // Replaced when the Broadcaster changes, so each Track waits for a keyframe.
    gate: ReceiverGate;
    // The video Track the Receiver asked for. The gate may move it to sub when it is slow.
    wanted: TVideoTrack;
    lastCongestedAt: number;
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
const EXPIRY_CHECK_MS: number = 5_000;
// A Receiver moved to sub goes back to main after this long without congestion.
const UPGRADE_AFTER_MS: number = 10_000;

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

        PicoLogger.log(`Media Relay on port ${this.server.port}`, 'relay');
    }

    public get port(): number {
        return this.server.port ?? this._options.port;
    }

    public stop(): Promise<void> {
        clearInterval(this.expiryTimer);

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

        const receiver: IReceiver = { gate: new ReceiverGate('main'), wanted: 'main', lastCongestedAt: 0 };
        broadcast.receivers.set(ws, receiver);

        if (broadcast.tracks) {
            ws.send(broadcast.tracks);
        }

        // The Frames since the last keyframe, so the picture shows at once.
        for (const frame of [...broadcast.cache.frames(receiver.gate.videoTrack), ...broadcast.cache.frames('audio')]) {
            if (receiver.gate.admit(frame, ws.getBufferedAmount() > CATCH_UP_BYTES ? 'saturated' : 'clear')) {
                ws.send(frame.bytes);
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

        if ((ws.data.role !== 'broadcaster') || (broadcast.broadcaster !== ws)) {
            ws.close(4003, 'Only the Broadcaster can send Frames');

            return;
        }

        let frame: IFrame;
        try {
            frame = decodeFrame(new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
        } catch (error) {
            PicoLogger.warn(`Dropped a malformed Frame on '${ws.data.broadcast}': ${error instanceof Error ? error.message : 'unknown'}`, 'relay');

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

        const receiver: IReceiver | undefined = broadcast.receivers.get(ws);

        if ((message?.type === 'video-track') && receiver) {
            receiver.wanted = message.track;
            receiver.gate.requestVideoTrack(message.track);
        }
    }

    private onClose(
        ws: TRelaySocket,
    ): void {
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
            const congestion: TCongestion = congestionOf(ws.getBufferedAmount());

            if (congestion !== 'clear') {
                receiver.lastCongestedAt = now;
            } else if ((receiver.wanted === 'main') && (receiver.gate.videoTrack === 'sub') && ((now - receiver.lastCongestedAt) > UPGRADE_AFTER_MS)) {
                receiver.gate.requestVideoTrack('main');
            }

            if (receiver.gate.admit(frame, congestion)) {
                ws.send(frame.bytes);
            }
        }
    }

    private broadcastOf(
        ws: TRelaySocket,
    ): IRelayBroadcast {
        const key: string = this.keyOf(ws);
        let broadcast: IRelayBroadcast | undefined = this.broadcasts.get(key);

        if (!broadcast) {
            broadcast = { cache: new KeyframeCache(MAX_CACHE_BYTES_PER_TRACK), receivers: new Map(), broadcasterIssuedAt: 0 };
            this.broadcasts.set(key, broadcast);
        }

        return broadcast;
    }

    private keyOf(
        ws: TRelaySocket,
    ): string {
        return `${ws.data.networkId}/${ws.data.broadcast}`;
    }

    /** A new Broadcaster, or none: its Frames do not follow the last ones. */
    private restart(
        broadcast: IRelayBroadcast,
    ): void {
        broadcast.cache.clear();
        broadcast.tracks = undefined;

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
