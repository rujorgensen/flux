import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { type TTrack, decodeFrame, encodeFrame } from '@flux/shared/media';
import type { TBroadcastName, TBroadcastRole } from '@flux/shared/types';
import * as jwt from 'jsonwebtoken';
import { MediaRelay } from './media-relay.class';
import { signRelayTicket } from './relay-ticket';

const SECRET: string = 'relay-spec-secret';

interface IClient {
    readonly ws: WebSocket;
    readonly frames: { track: TTrack; keyframe: boolean; timestamp: number; bytes: Uint8Array; }[];
    readonly texts: unknown[];
    readonly closed: Promise<number>;
}

let relay: MediaRelay;
let nameCounter: number = 0;

/** A fresh Broadcast name per test, so tests do not share Relay state. */
const nextName = (): TBroadcastName => `cam-${++nameCounter}` as TBroadcastName;

const ticketFor = (
    broadcast: TBroadcastName,
    role: TBroadcastRole,
    networkId: string = 'network-a',
): string => signRelayTicket({ networkId, broadcast, role, address: `m/p/${crypto.randomUUID()}` }, SECRET);

async function connect(
    ticket: string,
): Promise<IClient> {
    const ws: WebSocket = new WebSocket(`ws://localhost:${relay.port}/?ticket=${ticket}`);
    ws.binaryType = 'arraybuffer';
    const client: IClient = {
        ws,
        frames: [],
        texts: [],
        closed: new Promise<number>((resolve) => ws.addEventListener('close', (event: CloseEvent) => resolve(event.code))),
    };

    ws.addEventListener('message', (event: MessageEvent) => {
        if (typeof event.data === 'string') {
            client.texts.push(JSON.parse(event.data));
        } else {
            const bytes: Uint8Array = new Uint8Array(event.data as ArrayBuffer);
            const { track, keyframe, timestamp } = decodeFrame(bytes);
            client.frames.push({ track, keyframe, timestamp, bytes });
        }
    });

    await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', () => reject(new Error('Could not connect')));
    });

    return client;
}

const frame = (
    track: TTrack,
    keyframe: boolean,
    timestamp: number,
): Uint8Array<ArrayBuffer> => encodeFrame({ track, keyframe, timestamp }, new Uint8Array([timestamp % 256, 1, 2, 3]));

/** A ticket with a chosen issue time and lifetime, as the Mesh would sign it. */
const customTicket = (
    broadcast: TBroadcastName,
    role: TBroadcastRole,
    options: { issuedAgoSeconds: number; expiresInSeconds: number; address?: string; },
): string => jwt.sign(
    { networkId: 'network-a', broadcast, role, address: options.address ?? `m/p/${crypto.randomUUID()}`, iat: Math.floor(Date.now() / 1_000) - options.issuedAgoSeconds },
    SECRET,
    { expiresIn: options.expiresInSeconds, jwtid: crypto.randomUUID() },
);

/** Waits until the Relay has handled everything sent so far. */
const settle = (): Promise<void> => Bun.sleep(50);

const timestamps = (client: IClient): number[] => client.frames.map((f) => f.timestamp);

describe('MediaRelay', () => {
    beforeAll(() => {
        relay = new MediaRelay({ port: 0, secret: SECRET });
    });

    afterAll(async () => {
        await relay.stop();
    });

    describe('tickets', () => {
        it('answers the health check', async () => {
            expect(await (await fetch(`http://localhost:${relay.port}/health`)).text()).toBe('ok');
        });

        it('refuses a ticket signed with another secret', async () => {
            const forged: string = signRelayTicket({ networkId: 'n', broadcast: 'cam' as TBroadcastName, role: 'broadcaster', address: 'm/p/c' }, 'wrong-secret');

            expect((await fetch(`http://localhost:${relay.port}/?ticket=${forged}`)).status).toBe(401);
        });

        it('refuses a request without a ticket', async () => {
            expect((await fetch(`http://localhost:${relay.port}/`)).status).toBe(401);
        });

        it('refuses a ticket the second time', async () => {
            const ticket: string = ticketFor(nextName(), 'receiver');
            const first: IClient = await connect(ticket);

            expect(await connect(ticket).then(() => 'connected', (error: Error) => error.message)).toBe('Could not connect');
            first.ws.close();
        });
    });

    describe('fan-out', () => {
        it('sends every Frame from the Broadcaster to every Receiver, unchanged', async () => {
            const name: TBroadcastName = nextName();
            const receivers: IClient[] = [await connect(ticketFor(name, 'receiver')), await connect(ticketFor(name, 'receiver'))];
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));
            const sent: Uint8Array<ArrayBuffer>[] = [frame('main', true, 1), frame('audio', true, 2), frame('main', false, 3)];

            for (const bytes of sent) {
                broadcaster.ws.send(bytes);
            }
            await settle();

            for (const receiver of receivers) {
                expect(receiver.frames.map((f) => f.bytes)).toEqual(sent);
            }
        });

        it('keeps Broadcasts with the same name on different Networks apart', async () => {
            const name: TBroadcastName = nextName();
            const other: IClient = await connect(ticketFor(name, 'receiver', 'network-b'));
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster', 'network-a'));

            broadcaster.ws.send(frame('main', true, 1));
            await settle();

            expect(other.frames).toEqual([]);
        });

        it('sends only the main video Track by default, and sub on request at a sub keyframe', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));

            broadcaster.ws.send(frame('main', true, 1));
            broadcaster.ws.send(frame('sub', true, 2));
            await settle();
            receiver.ws.send(JSON.stringify({ type: 'video-track', track: 'sub' }));
            await settle();
            broadcaster.ws.send(frame('main', false, 3));
            broadcaster.ws.send(frame('sub', false, 4));
            broadcaster.ws.send(frame('sub', true, 5));
            broadcaster.ws.send(frame('main', false, 6));
            broadcaster.ws.send(frame('sub', false, 7));
            await settle();

            expect(timestamps(receiver)).toEqual([1, 3, 5, 7]);
        });
    });

    describe('a new Receiver', () => {
        it('gets the Frames since the last keyframe and the Track codecs at once', async () => {
            const name: TBroadcastName = nextName();
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));
            broadcaster.ws.send(JSON.stringify({ type: 'tracks', tracks: { main: 'avc1.640028', audio: 'opus' } }));
            for (const bytes of [frame('main', true, 1), frame('main', false, 2), frame('main', true, 3), frame('main', false, 4), frame('audio', true, 5)]) {
                broadcaster.ws.send(bytes);
            }
            await settle();

            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            await settle();

            expect(receiver.texts).toEqual([{ type: 'tracks', tracks: { main: 'avc1.640028', audio: 'opus' } }]);
            expect(timestamps(receiver)).toEqual([3, 4, 5]);
        });

        it('waits for a keyframe when the cache is empty', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));

            broadcaster.ws.send(frame('main', false, 1));
            broadcaster.ws.send(frame('main', true, 2));
            await settle();

            expect(timestamps(receiver)).toEqual([2]);
        });
    });

    describe('the Broadcaster', () => {
        it('is replaced by a newer Broadcaster, and the cache starts again', async () => {
            const name: TBroadcastName = nextName();
            const old: IClient = await connect(ticketFor(name, 'broadcaster'));
            old.ws.send(frame('main', true, 1));
            await settle();

            const newer: IClient = await connect(ticketFor(name, 'broadcaster'));

            expect(await old.closed).toBe(4001);

            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            newer.ws.send(frame('main', false, 2));
            newer.ws.send(frame('main', true, 3));
            await settle();

            expect(timestamps(receiver)).toEqual([3]);
        });

        it('makes connected Receivers wait for a keyframe from a new Broadcaster', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const old: IClient = await connect(ticketFor(name, 'broadcaster'));
            old.ws.send(frame('main', true, 1));
            old.ws.send(frame('audio', true, 2));
            await settle();

            const newer: IClient = await connect(ticketFor(name, 'broadcaster'));
            newer.ws.send(frame('main', false, 3));
            newer.ws.send(frame('audio', false, 4));
            newer.ws.send(frame('main', true, 5));
            newer.ws.send(frame('audio', true, 6));
            await settle();

            expect(timestamps(receiver)).toEqual([1, 2, 5, 6]);
        });

        it('refuses a Broadcaster ticket older than the current Broadcaster', async () => {
            const name: TBroadcastName = nextName();
            const newer: IClient = await connect(ticketFor(name, 'broadcaster'));
            const stale: IClient = await connect(customTicket(name, 'broadcaster', { issuedAgoSeconds: 30, expiresInSeconds: 60 }));

            expect(await stale.closed).toBe(4001);
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            newer.ws.send(frame('main', true, 1));
            await settle();
            expect(timestamps(receiver)).toEqual([1]);
        });

        it('clears the cache and the codecs when it goes offline', async () => {
            const name: TBroadcastName = nextName();
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));
            broadcaster.ws.send(JSON.stringify({ type: 'tracks', tracks: { main: 'avc1.640028' } }));
            broadcaster.ws.send(frame('main', true, 1));
            await settle();
            // Keep the Broadcast alive in the Relay with a Receiver.
            await connect(ticketFor(name, 'receiver'));

            broadcaster.ws.close();
            await broadcaster.closed;
            await settle();

            const late: IClient = await connect(ticketFor(name, 'receiver'));
            await settle();

            expect(late.frames).toEqual([]);
            expect(late.texts).toEqual([]);
        });

        it('ignores a malformed Frame and keeps going', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));

            broadcaster.ws.send(new Uint8Array([1, 2, 3]));
            broadcaster.ws.send(frame('main', true, 1));
            await settle();

            expect(timestamps(receiver)).toEqual([1]);
        });

        it('ignores invalid codec announcements', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const broadcaster: IClient = await connect(ticketFor(name, 'broadcaster'));

            broadcaster.ws.send(JSON.stringify({ type: 'tracks', tracks: { main: '<script>' } }));
            broadcaster.ws.send(JSON.stringify({ type: 'tracks', tracks: { video: 'avc1' } }));
            broadcaster.ws.send('not json');
            await settle();

            expect(receiver.texts).toEqual([]);
        });
    });

    describe('ticket lifetime', () => {
        it('closes a socket whose ticket expired, and keeps one with a renewed ticket', async () => {
            const name: TBroadcastName = nextName();
            const address: string = 'm/p/renewing';
            const expiring: IClient = await connect(customTicket(name, 'receiver', { issuedAgoSeconds: 0, expiresInSeconds: 1 }));
            const renewing: IClient = await connect(customTicket(name, 'receiver', { issuedAgoSeconds: 0, expiresInSeconds: 1, address }));
            const wrongRenewal: IClient = await connect(customTicket(name, 'receiver', { issuedAgoSeconds: 0, expiresInSeconds: 1 }));

            renewing.ws.send(JSON.stringify({ type: 'ticket', ticket: signRelayTicket({ networkId: 'network-a', broadcast: name, role: 'receiver', address }, SECRET) }));
            // A ticket for another Member does not renew.
            wrongRenewal.ws.send(JSON.stringify({ type: 'ticket', ticket: ticketFor(name, 'receiver') }));

            expect(await expiring.closed).toBe(4002);
            expect(await wrongRenewal.closed).toBe(4002);
            expect(renewing.ws.readyState).toBe(WebSocket.OPEN);
            renewing.ws.close();
        }, 15_000);
    });

    describe('WebRTC', () => {
        it('answers an offer with rtc-unavailable when it has no WebRTC, and keeps the socket', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));

            receiver.ws.send(JSON.stringify({ type: 'rtc-offer', sdp: 'v=0' }));
            await settle();

            expect(receiver.texts).toEqual([{ type: 'rtc-unavailable' }]);
            expect(receiver.ws.readyState).toBe(WebSocket.OPEN);
            receiver.ws.close();
        });
    });

    describe('a Receiver', () => {
        it('cannot publish: the Relay closes it', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const other: IClient = await connect(ticketFor(name, 'receiver'));

            receiver.ws.send(frame('main', true, 1));

            expect(await receiver.closed).toBe(4003);
            await settle();
            expect(other.frames).toEqual([]);
        });

        it('cannot announce codecs', async () => {
            const name: TBroadcastName = nextName();
            const receiver: IClient = await connect(ticketFor(name, 'receiver'));
            const other: IClient = await connect(ticketFor(name, 'receiver'));

            receiver.ws.send(JSON.stringify({ type: 'tracks', tracks: { main: 'avc1.640028' } }));
            await settle();

            expect(other.texts).toEqual([]);
        });
    });
});
