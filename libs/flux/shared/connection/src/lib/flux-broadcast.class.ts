/**
 * A joined Broadcast (ADR-0006). The Mesh gives the role and the live /
 * offline state; the Frames go through the Media Relay, over a WebSocket.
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

/** How the Frames travel. FLUX-26 adds `webrtc`, FLUX-28 adds `lan`. */
export type TMediaPath = 'websocket';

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
    // The path to the Relay opened (`websocket`) or closed (`undefined`).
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
    // Encryption and decryption are async: chain them so Frames keep their order.
    private sendChain: Promise<void> = Promise.resolve();
    private receiveChain: Promise<void> = Promise.resolve();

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

                if (this.relaySocket?.readyState === WebSocket.OPEN) {
                    this.relaySocket.send(encodeFrame(frame, payload));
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
        });

        ws.addEventListener('message', (event: MessageEvent) => this.onRelayMessage(event.data as string | ArrayBuffer));

        ws.addEventListener('close', (event: CloseEvent) => {
            if (this.relaySocket !== ws) {
                return;
            }

            this.relaySocket = undefined;
            clearInterval(this.renewTimer);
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
                this._tracks = message.tracks;
                this.emit('tracks', message.tracks);
            }

            return;
        }

        let frame: IFrame;
        try {
            frame = decodeFrame(new Uint8Array(data));
        } catch {
            return;
        }

        const cipher: FrameCipher | undefined = this._link.cipher;

        this.receiveChain = this.receiveChain
            .then(async (): Promise<void> => {
                const data_: Uint8Array = cipher ? await cipher.decrypt(frame, frame.payload) : frame.payload;

                this.emit('frame', { track: frame.track, keyframe: frame.keyframe, timestamp: frame.timestamp, data: data_ });
            })
            .catch(() => PicoLogger.error(`Could not decrypt a Frame on '${this.name}': is the secretKey the same as the Broadcaster's?`, 'broadcast'));
    }

    private sendTracks(): void {
        if ((this.relaySocket?.readyState === WebSocket.OPEN) && (Object.keys(this._tracks).length > 0)) {
            this.relaySocket.send(JSON.stringify({ type: 'tracks', tracks: this._tracks }));
        }
    }

    private setPath(
        path: TMediaPath | undefined,
    ): void {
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
