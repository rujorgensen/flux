/**
 * A joined Broadcast (ADR-0006). The Mesh gives the role and the live /
 * offline state; the Frames go through the Media Relay. The WebSocket to the
 * Relay opens first, so Frames flow at once. Where `RTCPeerConnection`
 * exists, the handle then offers WebRTC over that socket and moves the Frames
 * to a data channel. When the channel fails,
 * the Frames go back to the socket and WebRTC is tried again later.
 *
 * LAN-direct (FLUX-28): a Receiver also offers the Broadcaster a Peer
 * Connection with ICE host candidates only, signaled through the Relay. It
 * connects only when the two are on one LAN. The Receiver then takes the
 * Frames from the Broadcaster and asks the Relay to pause. When the LAN path
 * fails, the Relay sends again from the last keyframe.
 */
import type {
    TBroadcastName,
    TBroadcastRole,
    TBroadcastState,
} from '@flux/shared/types';
import {
    type IFrame,
    type TTrack,
    type TTrackCodecs,
    type TVideoTrack,
    FrameChunker,
    FrameReassembler,
    MAX_LAN_RECEIVERS,
    decodeFrame,
    encodeFrame,
    parseRelayMessage,
} from '@flux/shared/media';
import { EventEmitter } from '@flux/shared/utils';
import { PicoLogger } from '@utils/pico-logger';
import type { FrameCipher } from './frame-cipher';

/** One encoded Frame, as the application sends or receives it. */
export interface IMediaFrame {
    readonly track: TTrack;
    readonly keyframe: boolean;
    /** Microseconds, as in WebCodecs. */
    readonly timestamp: number;
    readonly data: Uint8Array;
}

/** How the Frames travel: through the Relay, or from the Broadcaster on the LAN (Receivers only). */
export type TMediaPath = 'webrtc' | 'websocket' | 'lan';

/** Where to connect for Frames: from the Mesh, with each join. */
export interface IRelayAccess {
    readonly url: string;
    /** Single-use: every connection needs a new one. */
    readonly ticket: string;
}

/** What the handle needs from the connection that made it. */
export interface IBroadcastLink {
    leave(): Promise<void>;
    /**
     * Joins again for a new Relay ticket. If the Authority refuses, the
     * connection drops the handle (with `removed` or `deleted`) and this rejects.
     */
    refreshAccess(): Promise<IRelayAccess | undefined>;
    readonly cipher: FrameCipher | undefined;
}

// The Relay closes with these: do not reconnect.
const CLOSE_REPLACED: number = 4001;
const CLOSE_NOT_ALLOWED: number = 4003;

const MIN_RECONNECT_DELAY_MS: number = 1_000;
const MAX_RECONNECT_DELAY_MS: number = 30_000;
// A Relay ticket lives 5 minutes: renew it well before, so a failed renewal
// can be tried again.
const RENEW_TICKET_EVERY_MS: number = 120_000;
// Without a STUN server, gathering takes milliseconds: this is a safety net.
const RTC_GATHER_TIMEOUT_MS: number = 3_000;
// From the offer to an open data channel.
const RTC_CONNECT_TIMEOUT_MS: number = 10_000;
const MIN_RTC_RETRY_DELAY_MS: number = 5_000;
const MAX_RTC_RETRY_DELAY_MS: number = 60_000;
// LAN-direct. Off the LAN, host candidates never connect: try again rarely.
const LAN_CONNECT_TIMEOUT_MS: number = 5_000;
const MIN_LAN_RETRY_DELAY_MS: number = 30_000;
const MAX_LAN_RETRY_DELAY_MS: number = 600_000;
// Above this, the LAN Receiver cannot keep up: drop to its next keyframe.
const LAN_CONGESTED_BYTES: number = 1024 * 1024;
const LAN_STATS_EVERY_MS: number = 5_000;
// After a move back to the Relay, its Frames up to the last LAN Frame are
// duplicates. Skip them for this long at most.
const SKIP_DUPLICATES_MS: number = 3_000;

/** Resolves when ICE gathering completes: all candidates are in the description (no trickle). */
const gathered = (
    pc: RTCPeerConnection,
): Promise<void> => new Promise<void>((resolve: () => void) => {
    const check = (): void => {
        if (pc.iceGatheringState === 'complete') {
            resolve();
        }
    };

    pc.addEventListener('icegatheringstatechange', check);
    setTimeout(resolve, RTC_GATHER_TIMEOUT_MS);
    check();
});

// Receiver: its Peer Connection to the Broadcaster.
interface ILanLink {
    readonly pc: RTCPeerConnection;
    channel?: RTCDataChannel;
    // The Frames come from here, and the Relay is paused.
    active: boolean;
}

// Broadcaster: one LAN Receiver.
interface ILanPeer {
    readonly pc: RTCPeerConnection;
    readonly chunker: FrameChunker;
    channel?: RTCDataChannel;
    track: TVideoTrack;
    // Waits for a keyframe of its Track before it gets Frames.
    gated: boolean;
    sentBytes: number;
}

interface IRtcPath {
    readonly pc: RTCPeerConnection;
    readonly chunker: FrameChunker;
    // Set while the data channel is open: the Frames go there.
    channel?: RTCDataChannel;
}

export class FluxBroadcast extends EventEmitter<{
    // The Broadcaster went live or offline.
    state: TBroadcastState;
    // The Authority deleted the Broadcast. The handle is dead after this.
    deleted: undefined;
    // The handle is dead, with the reason: the join after a reconnect failed
    // (for example 'Not authorized'), or another Agent took the Broadcaster
    // seat. Join again for a new handle.
    removed: string;
    // Receiver: a Frame, decrypted when the Agent has a `secretKey`.
    frame: IMediaFrame;
    // Receiver: the Broadcaster announced the codec of each Track.
    tracks: TTrackCodecs;
    // The path to the Relay changed (`webrtc`, `websocket`) or closed (`undefined`).
    path: TMediaPath | undefined;
}> {

    private _tracks: TTrackCodecs = {};
    private _path: TMediaPath | undefined;
    private wantedVideoTrack: TVideoTrack = 'main';

    private relaySocket: WebSocket | undefined;
    private access: IRelayAccess | undefined;
    private closed: boolean = false;
    private reconnectDelayMs: number = MIN_RECONNECT_DELAY_MS;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private renewTimer: ReturnType<typeof setInterval> | undefined;
    private rtc: IRtcPath | undefined;
    private rtcTimer: ReturnType<typeof setTimeout> | undefined;
    private rtcRetryDelayMs: number = MIN_RTC_RETRY_DELAY_MS;
    // Encryption and decryption are async: chain them so Frames keep their order.
    private sendChain: Promise<void> = Promise.resolve();
    private receiveChain: Promise<void> = Promise.resolve();
    // The path to the Relay; `path` shows `lan` over it while LAN-direct is active.
    private relayPath: TMediaPath | undefined;
    private lan: ILanLink | undefined;
    private lanTimer: ReturnType<typeof setTimeout> | undefined;
    private lanRetryAt: number = 0;
    private lanRetryDelayMs: number = MIN_LAN_RETRY_DELAY_MS;
    private readonly lastTimestamps: Map<TTrack, number> = new Map();
    private skipDuplicatesUntil: number = 0;
    private readonly lanPeers: Map<string, ILanPeer> = new Map();
    private lanStatsTimer: ReturnType<typeof setInterval> | undefined;

    constructor(
        public readonly name: TBroadcastName,
        public readonly role: TBroadcastRole,
        private _state: TBroadcastState,
        private readonly _link: IBroadcastLink,
    ) {
        super();
    }

    /** `live` while an Agent holds the Broadcaster seat. */
    public get state(): TBroadcastState {
        return this._state;
    }

    /** The codec of each Track, as the Broadcaster announced it. */
    public get tracks(): TTrackCodecs {
        return this._tracks;
    }

    /** How Frames travel now, or `undefined` while there is no path to the Relay. */
    public get path(): TMediaPath | undefined {
        return this._path;
    }

    /** Leaves the Broadcast. A Broadcaster gives up the seat. */
    public leave(): Promise<void> {
        this.close();

        return this._link.leave();
    }

    // ****************************************************************************
    // *** Broadcaster
    // ****************************************************************************

    /**
     * Announces the codec of each Track (for example `{ main: 'avc1.640028',
     * audio: 'opus' }`). Receivers get it before the Frames. Flux never converts it.
     */
    public setTracks(
        tracks: TTrackCodecs,
    ): void {
        this.assertRole('broadcaster', 'setTracks');
        this._tracks = { ...tracks };
        this.sendTracks();
    }

    /**
     * Sends one encoded Frame. Without a path to the Relay the Frame is dropped:
     * live media does not queue. Start each Track with a keyframe.
     */
    public sendFrame(
        frame: IMediaFrame,
    ): void {
        this.assertRole('broadcaster', 'sendFrame');

        const cipher: FrameCipher | undefined = this._link.cipher;

        this.sendChain = this.sendChain
            .then(async (): Promise<void> => {
                const payload: Uint8Array = cipher ? await cipher.encrypt(frame, frame.data) : frame.data;
                const bytes: Uint8Array<ArrayBuffer> = encodeFrame(frame, payload);
                const channel: RTCDataChannel | undefined = this.rtc?.channel;

                this.sendLan(frame, bytes);

                if (channel && this.rtc) {
                    for (const chunk of this.rtc.chunker.chunk(bytes)) {
                        channel.send(chunk);
                    }
                } else if (this.relaySocket?.readyState === WebSocket.OPEN) {
                    this.relaySocket.send(bytes);
                }
            })
            .catch((error: unknown) => PicoLogger.error(`Could not send a Frame on '${this.name}': ${String(error)}`, 'broadcast'));
    }

    // ****************************************************************************
    // *** Receiver
    // ****************************************************************************

    /**
     * Asks for the main or the sub video Track. The Relay switches at the next
     * keyframe of that Track. It may move a slow Receiver to sub by itself.
     */
    public requestVideoTrack(
        track: TVideoTrack,
    ): void {
        this.assertRole('receiver', 'requestVideoTrack');
        this.wantedVideoTrack = track;

        if (this.relaySocket?.readyState === WebSocket.OPEN) {
            this.relaySocket.send(JSON.stringify({ type: 'video-track', track }));
        }

        if (this.lan?.channel?.readyState === 'open') {
            this.lan.channel.send(JSON.stringify({ type: 'video-track', track }));
        }
    }

    // ****************************************************************************
    // *** Internal: called by the connection
    // ****************************************************************************

    /** @internal Emits `state` only on a change. */
    public updateState(
        state: TBroadcastState,
    ): void {
        if (state === this._state) {
            return;
        }

        this._state = state;
        this.emit('state', state);
    }

    /** @internal A new Relay ticket, from a join. Connects if there is no path. */
    public updateAccess(
        access: IRelayAccess | undefined,
    ): void {
        this.access = access;

        if (!this.closed && !this.relaySocket && access) {
            this.connect(access);
        }
    }

    /** @internal Stops the path to the Relay for good. */
    public close(): void {
        this.closed = true;
        clearTimeout(this.reconnectTimer);
        clearInterval(this.renewTimer);
        this.closeRtc();
        if (this.lan) {
            this.dropLan(this.lan);
        }
        for (const peer of this.lanPeers.values()) {
            peer.pc.close();
        }
        this.lanPeers.clear();
        clearInterval(this.lanStatsTimer);
        this.relaySocket?.close();
    }

    // ****************************************************************************
    // *** Relay path
    // ****************************************************************************

    private connect(
        access: IRelayAccess,
    ): void {
        const url: URL = new URL(access.url);
        url.searchParams.set('ticket', access.ticket);
        // A ticket works once.
        this.access = undefined;

        const ws: WebSocket = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        this.relaySocket = ws;

        ws.addEventListener('open', () => {
            this.reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
            this.setPath('websocket');
            this.renewTimer = setInterval(() => this.renewTicket(ws), RENEW_TICKET_EVERY_MS);

            if (this.role === 'broadcaster') {
                this.sendTracks();
            } else if (this.wantedVideoTrack !== 'main') {
                ws.send(JSON.stringify({ type: 'video-track', track: this.wantedVideoTrack }));
            }

            // The LAN path outlives a Relay socket: the new one must pause too.
            if (this.lan?.active) {
                ws.send(JSON.stringify({ type: 'relay-pause', paused: true }));
            }

            void this.startRtc(ws);
        });

        ws.addEventListener('message', (event: MessageEvent) => this.onRelayMessage(event.data as string | ArrayBuffer));

        ws.addEventListener('close', (event: CloseEvent) => {
            if (this.relaySocket !== ws) {
                return;
            }

            this.relaySocket = undefined;
            clearInterval(this.renewTimer);
            // WebRTC is signaled on this socket, and lives as long as it.
            this.closeRtc();
            this.setPath(undefined);

            if (this.closed) {
                return;
            }

            if ((event.code === CLOSE_REPLACED) || (event.code === CLOSE_NOT_ALLOWED)) {
                // Leave first: a join from a `removed` listener must get a new handle.
                void this.leave().catch(() => undefined);
                this.emit('removed', event.reason || 'Closed by the Media Relay');

                return;
            }

            this.scheduleReconnect();
        });
    }

    /** The Relay closes the socket when its ticket expires. */
    private renewTicket(
        ws: WebSocket,
    ): void {
        this._link
            .refreshAccess()
            .then((access: IRelayAccess | undefined) => {
                if (access && (ws.readyState === WebSocket.OPEN)) {
                    ws.send(JSON.stringify({ type: 'ticket', ticket: access.ticket }));
                }
            })
            // A refusal drops the handle; other errors wait for the next try.
            .catch(() => undefined);
    }

    private scheduleReconnect(): void {
        const delayMs: number = this.reconnectDelayMs;
        this.reconnectDelayMs = Math.min(delayMs * 2, MAX_RECONNECT_DELAY_MS);

        this.reconnectTimer = setTimeout(
            () => {
                if (this.closed || this.relaySocket) {
                    return;
                }

                // A fresh ticket from the Mesh: the last one is used.
                void this._link
                    .refreshAccess()
                    .catch(() => undefined)
                    .then((access: IRelayAccess | undefined) => {
                        if (access) {
                            this.updateAccess(access);
                        } else if (!this.closed && !this.relaySocket) {
                            this.scheduleReconnect();
                        }
                    });
            },
            delayMs,
        );
    }

    private onRelayMessage(
        data: string | ArrayBuffer,
    ): void {
        if (typeof data === 'string') {
            const message = parseRelayMessage(data);

            if (message?.type === 'tracks') {
                // A new encoder: its timestamps do not follow the last ones.
                this.lastTimestamps.clear();
                this._tracks = message.tracks;
                this.emit('tracks', message.tracks);
            } else if ((message?.type === 'lan-offer') && message.from) {
                void this.answerLan(message.from, message.sdp, message.track);
            } else if ((message?.type === 'lan-answer') && this.lan && !this.lan.channel) {
                const lan: ILanLink = this.lan;

                lan.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp }).catch(() => this.dropLan(lan));
            } else if ((message?.type === 'rtc-answer') && this.rtc) {
                const rtc: IRtcPath = this.rtc;

                rtc.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp }).catch(() => this.dropRtc(rtc));
            } else if (message?.type === 'rtc-unavailable') {
                // Not on this socket: the next one asks again.
                this.closeRtc();
            }

            return;
        }

        this.onFrameBytes(new Uint8Array(data), false);
    }

    private onFrameBytes(
        bytes: Uint8Array,
        fromLan: boolean,
    ): void {
        let frame: IFrame;
        try {
            frame = decodeFrame(bytes);
        } catch {
            return;
        }

        if (fromLan && this.lan && !this.lan.active) {
            // Switch at a keyframe, so the decoder starts clean.
            if (!this.isSwitchPoint(frame)) {
                return;
            }

            this.lan.active = true;
            this.lanRetryDelayMs = MIN_LAN_RETRY_DELAY_MS;
            if (this.relaySocket?.readyState === WebSocket.OPEN) {
                this.relaySocket.send(JSON.stringify({ type: 'relay-pause', paused: true }));
            }
            this.emitPath();
        } else if (fromLan !== (this.lan?.active === true)) {
            return;
        } else if (!fromLan) {
            // A Frame from the Relay: the Broadcaster is there to answer an offer.
            this.startLan();
        }

        const last: number | undefined = this.lastTimestamps.get(frame.track);

        if ((last !== undefined) && (frame.timestamp <= last) && (Date.now() < this.skipDuplicatesUntil)) {
            return;
        }

        this.lastTimestamps.set(frame.track, Math.max(last ?? frame.timestamp, frame.timestamp));

        const cipher: FrameCipher | undefined = this._link.cipher;

        this.receiveChain = this.receiveChain
            .then(async (): Promise<void> => {
                const data_: Uint8Array = cipher ? await cipher.decrypt(frame, frame.payload) : frame.payload;

                this.emit('frame', { track: frame.track, keyframe: frame.keyframe, timestamp: frame.timestamp, data: data_ });
            })
            .catch(() => PicoLogger.error(`Could not decrypt a Frame on '${this.name}': is the secretKey the same as the Broadcaster's?`, 'broadcast'));
    }

    // ****************************************************************************
    // *** WebRTC path
    // ****************************************************************************

    /** Offers a data channel to the Relay over `ws`, with all ICE candidates (no trickle). */
    private async startRtc(
        ws: WebSocket,
    ): Promise<void> {
        // In Bun, a polyfill such as werift's provides it.
        if (this.closed || (this.relaySocket !== ws) || (typeof globalThis.RTCPeerConnection !== 'function')) {
            return;
        }

        this.closeRtc();

        const pc: RTCPeerConnection = new RTCPeerConnection();
        // Reliable and ordered, as the WebSocket: the Relay drops Frames for a
        // slow Receiver. Partial reliability (maxRetransmits) lost Frames
        // between Chrome and werift even on localhost.
        const channel: RTCDataChannel = pc.createDataChannel('frames');
        const reassembler: FrameReassembler = new FrameReassembler();
        const rtc: IRtcPath = { pc, chunker: new FrameChunker() };

        this.rtc = rtc;
        channel.binaryType = 'arraybuffer';

        channel.addEventListener('open', () => {
            if (this.rtc !== rtc) {
                return;
            }

            clearTimeout(this.rtcTimer);
            this.rtcRetryDelayMs = MIN_RTC_RETRY_DELAY_MS;
            rtc.channel = channel;
            this.setPath('webrtc');
        });
        channel.addEventListener('close', () => this.dropRtc(rtc));
        channel.addEventListener('message', (event: MessageEvent) => {
            const bytes: Uint8Array | undefined = ((this.rtc === rtc) && (event.data instanceof ArrayBuffer)) ? reassembler.push(new Uint8Array(event.data)) : undefined;

            if (bytes) {
                this.onFrameBytes(bytes, false);
            }
        });
        pc.addEventListener('connectionstatechange', () => {
            if ((pc.connectionState === 'failed') || (pc.connectionState === 'closed')) {
                this.dropRtc(rtc);
            }
        });

        this.rtcTimer = setTimeout(() => this.dropRtc(rtc), RTC_CONNECT_TIMEOUT_MS);

        try {
            await pc.setLocalDescription(await pc.createOffer());
            await gathered(pc);
        } catch {
            this.dropRtc(rtc);

            return;
        }

        if ((this.rtc === rtc) && (ws.readyState === WebSocket.OPEN) && pc.localDescription) {
            ws.send(JSON.stringify({ type: 'rtc-offer', sdp: pc.localDescription.sdp }));
        }
    }

    /** The data channel failed: back to the socket, and try WebRTC again later. */
    private dropRtc(
        rtc: IRtcPath,
    ): void {
        if (this.rtc !== rtc) {
            return;
        }

        const wasOpen: boolean = !!rtc.channel;
        this.closeRtc();

        const ws: WebSocket | undefined = this.relaySocket;

        if (!ws) {
            return;
        }

        if (wasOpen && (this.role === 'receiver') && (ws.readyState === WebSocket.OPEN)) {
            // The Relay sends again from the last keyframe: skip what already came.
            this.skipDuplicatesUntil = Date.now() + SKIP_DUPLICATES_MS;
            ws.send(JSON.stringify({ type: 'rtc-closed' }));
        }

        this.setPath('websocket');

        const delayMs: number = this.rtcRetryDelayMs;
        this.rtcRetryDelayMs = Math.min(delayMs * 2, MAX_RTC_RETRY_DELAY_MS);
        this.rtcTimer = setTimeout(() => void this.startRtc(ws), delayMs);
    }

    private closeRtc(): void {
        const rtc: IRtcPath | undefined = this.rtc;

        this.rtc = undefined;
        clearTimeout(this.rtcTimer);
        rtc?.pc.close();
    }

    // ****************************************************************************
    // *** LAN-direct (FLUX-28)
    // ****************************************************************************

    /** Receiver: offers the Broadcaster a Peer Connection with host candidates only. */
    private startLan(): void {
        const ws: WebSocket | undefined = this.relaySocket;

        if ((this.role !== 'receiver') || this.closed || this.lan || (Date.now() < this.lanRetryAt)
            || (ws?.readyState !== WebSocket.OPEN) || (typeof globalThis.RTCPeerConnection !== 'function')) {
            return;
        }

        // No STUN or TURN: only host candidates, which connect only on one LAN.
        const pc: RTCPeerConnection = new RTCPeerConnection({ iceServers: [] });
        const channel: RTCDataChannel = pc.createDataChannel('lan-frames');
        const reassembler: FrameReassembler = new FrameReassembler();
        const lan: ILanLink = { pc, active: false };

        this.lan = lan;
        channel.binaryType = 'arraybuffer';
        channel.addEventListener('open', () => {
            if (this.lan === lan) {
                clearTimeout(this.lanTimer);
                lan.channel = channel;
            }
        });
        channel.addEventListener('close', () => this.dropLan(lan));
        channel.addEventListener('message', (event: MessageEvent) => {
            const bytes: Uint8Array | undefined = ((this.lan === lan) && (event.data instanceof ArrayBuffer)) ? reassembler.push(new Uint8Array(event.data)) : undefined;

            if (bytes) {
                this.onFrameBytes(bytes, true);
            }
        });
        pc.addEventListener('connectionstatechange', () => {
            if ((pc.connectionState === 'failed') || (pc.connectionState === 'closed')) {
                this.dropLan(lan);
            }
        });

        clearTimeout(this.lanTimer);
        this.lanTimer = setTimeout(() => this.dropLan(lan), LAN_CONNECT_TIMEOUT_MS);

        void (async (): Promise<void> => {
            try {
                await pc.setLocalDescription(await pc.createOffer());
                await gathered(pc);
            } catch {
                this.dropLan(lan);

                return;
            }

            if ((this.lan === lan) && (ws.readyState === WebSocket.OPEN) && pc.localDescription) {
                ws.send(JSON.stringify({ type: 'lan-offer', sdp: pc.localDescription.sdp, track: this.wantedVideoTrack }));
            }
        })();
    }

    /** Receiver: the LAN path failed, or did not connect. Back to the Relay, and try again later. */
    private dropLan(
        lan: ILanLink,
    ): void {
        if (this.lan !== lan) {
            return;
        }

        this.lan = undefined;
        clearTimeout(this.lanTimer);
        lan.pc.close();

        if (lan.active) {
            this.skipDuplicatesUntil = Date.now() + SKIP_DUPLICATES_MS;
            if (this.relaySocket?.readyState === WebSocket.OPEN) {
                this.relaySocket.send(JSON.stringify({ type: 'relay-pause', paused: false }));
            }
            this.emitPath();
        }

        if (this.closed) {
            return;
        }

        const delayMs: number = this.lanRetryDelayMs;
        this.lanRetryDelayMs = Math.min(delayMs * 2, MAX_LAN_RETRY_DELAY_MS);
        this.lanRetryAt = Date.now() + delayMs;
        this.lanTimer = setTimeout(() => this.startLan(), delayMs);
    }

    /** A keyframe of video, or of audio when there is no video. */
    private isSwitchPoint(
        frame: Pick<IFrame, 'track' | 'keyframe'>,
    ): boolean {
        const hasVideo: boolean = !!(this._tracks.main ?? this._tracks.sub);

        return frame.keyframe && ((frame.track !== 'audio') || !hasVideo);
    }

    /** Broadcaster: answers a Receiver's offer, which the Relay forwarded. */
    private async answerLan(
        from: string,
        sdp: string,
        track: TVideoTrack,
    ): Promise<void> {
        if ((this.role !== 'broadcaster') || this.closed || (typeof globalThis.RTCPeerConnection !== 'function')) {
            return;
        }

        this.lanPeers.get(from)?.pc.close();
        this.lanPeers.delete(from);

        // The others stay on the Relay.
        if (this.lanPeers.size >= MAX_LAN_RECEIVERS) {
            return;
        }

        const pc: RTCPeerConnection = new RTCPeerConnection({ iceServers: [] });
        const peer: ILanPeer = { pc, chunker: new FrameChunker(), track, gated: true, sentBytes: 0 };
        const drop = (): void => {
            if (this.lanPeers.get(from) === peer) {
                this.lanPeers.delete(from);
            }
            pc.close();
        };
        const timer: ReturnType<typeof setTimeout> = setTimeout(() => !peer.channel && drop(), 2 * LAN_CONNECT_TIMEOUT_MS);

        this.lanPeers.set(from, peer);
        pc.addEventListener('datachannel', (event: RTCDataChannelEvent) => {
            const channel: RTCDataChannel = event.channel;
            const opened = (): void => {
                clearTimeout(timer);
                peer.channel = channel;
            };

            channel.binaryType = 'arraybuffer';
            channel.addEventListener('open', opened);
            channel.addEventListener('close', drop);
            channel.addEventListener('message', (message: MessageEvent) => {
                const parsed = (typeof message.data === 'string') ? parseRelayMessage(message.data) : undefined;

                if (parsed?.type === 'video-track') {
                    peer.track = parsed.track;
                    peer.gated = true;
                }
            });
            if (channel.readyState === 'open') {
                opened();
            }
        });
        pc.addEventListener('connectionstatechange', () => {
            if ((pc.connectionState === 'failed') || (pc.connectionState === 'closed')) {
                drop();
            }
        });

        try {
            await pc.setRemoteDescription({ type: 'offer', sdp });
            await pc.setLocalDescription(await pc.createAnswer());
            await gathered(pc);
        } catch {
            drop();

            return;
        }

        if ((this.lanPeers.get(from) === peer) && (this.relaySocket?.readyState === WebSocket.OPEN) && pc.localDescription) {
            this.relaySocket.send(JSON.stringify({ type: 'lan-answer', sdp: pc.localDescription.sdp, to: from }));
        }

        this.lanStatsTimer ??= setInterval(() => this.sendLanStats(), LAN_STATS_EVERY_MS);
    }

    /** Broadcaster: the same bytes as to the Relay, to each LAN Receiver. */
    private sendLan(
        frame: IMediaFrame,
        bytes: Uint8Array,
    ): void {
        for (const peer of this.lanPeers.values()) {
            const channel: RTCDataChannel | undefined = peer.channel;

            if ((channel?.readyState !== 'open') || ((frame.track !== 'audio') && (frame.track !== peer.track))) {
                continue;
            }

            if (channel.bufferedAmount > LAN_CONGESTED_BYTES) {
                peer.gated = true;
                continue;
            }

            if (peer.gated) {
                if (!this.isSwitchPoint(frame)) {
                    continue;
                }
                peer.gated = false;
            }

            for (const chunk of peer.chunker.chunk(bytes)) {
                channel.send(chunk);
            }
            peer.sentBytes += bytes.byteLength;
        }
    }

    /** Broadcaster: self-reported, for display only (never billed). */
    private sendLanStats(): void {
        if (this.relaySocket?.readyState !== WebSocket.OPEN) {
            return;
        }

        const receivers: { address: string; kbps: number; }[] = [...this.lanPeers].map(([address, peer]: [string, ILanPeer]) => {
            const kbps: number = Math.round(peer.sentBytes * 8 / LAN_STATS_EVERY_MS);
            peer.sentBytes = 0;

            return { address, kbps };
        });

        this.relaySocket.send(JSON.stringify({ type: 'lan-stats', receivers }));
    }

    private sendTracks(): void {
        if ((this.relaySocket?.readyState === WebSocket.OPEN) && (Object.keys(this._tracks).length > 0)) {
            this.relaySocket.send(JSON.stringify({ type: 'tracks', tracks: this._tracks }));
        }
    }

    private setPath(
        path: TMediaPath | undefined,
    ): void {
        this.relayPath = path;
        this.emitPath();
    }

    private emitPath(): void {
        const path: TMediaPath | undefined = this.lan?.active ? 'lan' : this.relayPath;

        if (path !== this._path) {
            this._path = path;
            this.emit('path', path);
        }
    }

    private assertRole(
        role: TBroadcastRole,
        method: string,
    ): void {
        if (this.role !== role) {
            throw new Error(`${method} is for the ${role === 'broadcaster' ? 'Broadcaster' : 'Receivers'} only`);
        }
    }
}
