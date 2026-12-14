/**
 * Text messages on a Media Relay socket (ADR-0006). Frames travel as binary
 * messages in the Frame format; these JSON messages carry the rest.
 *
 * - `tracks`: Broadcaster → Relay → Receivers. The codec of each Track, as-is
 *   (for example `avc1.640028`). Flux never converts it.
 * - `video-track`: Receiver → Relay. Asks for the main or the sub video Track.
 * - `ticket`: Member → Relay. A new ticket from the Mesh, before the one of
 *   the socket expires. The Relay closes the socket when its ticket expires.
 * - `rtc-offer`: Member → Relay. An SDP offer with all ICE candidates (no
 *   trickle), to move the Frames to a WebRTC data channel.
 * - `rtc-answer`: Relay → Member. The SDP answer, with all ICE candidates.
 * - `rtc-unavailable`: Relay → Member. This Relay has no WebRTC: stay on the
 *   socket.
 * - `rtc-closed`: Receiver → Relay. Its data channel failed: send on the
 *   socket again, from the last keyframe (FLUX-40). Without it, the Relay
 *   sends into the dead channel until it notices.
 *
 * LAN-direct (FLUX-28): a Receiver on the Broadcaster's LAN gets the Frames
 * from the Broadcaster over WebRTC, ICE host candidates only. The Relay
 * forwards the signaling between the two sockets of one Broadcast.
 * - `lan-offer`: Receiver → Relay → Broadcaster. The Relay adds `from`, the
 *   Receiver's address. `track` is the video Track the Receiver wants.
 * - `lan-answer`: Broadcaster → Relay → Receiver `to`.
 * - `relay-pause`: Receiver → Relay. `true` while its Frames come over the
 *   LAN; `false` to get them from the Relay again, from the last keyframe.
 * - `lan-stats`: Broadcaster → Relay. What it sends to each LAN Receiver,
 *   self-reported, for display only (ADR-0004: Clients are untrusted).
 */
import type { TTrack, TVideoTrack } from './frame';

export type TTrackCodecs = Partial<Record<TTrack, string>>;

export type TRelayMessage =
    | { readonly type: 'tracks'; readonly tracks: TTrackCodecs; }
    | { readonly type: 'video-track'; readonly track: TVideoTrack; }
    | { readonly type: 'ticket'; readonly ticket: string; }
    | { readonly type: 'rtc-offer' | 'rtc-answer'; readonly sdp: string; }
    | { readonly type: 'rtc-unavailable' | 'rtc-closed'; }
    | { readonly type: 'lan-offer'; readonly sdp: string; readonly track: TVideoTrack; readonly from?: string; }
    | { readonly type: 'lan-answer'; readonly sdp: string; readonly to: string; }
    | { readonly type: 'relay-pause'; readonly paused: boolean; }
    | { readonly type: 'lan-stats'; readonly receivers: readonly { readonly address: string; readonly kbps: number; }[]; };

// An offer with one data channel and a few dozen candidates is a few KiB.
const MAX_SDP_LENGTH = 32 * 1024;

const TRACKS: readonly TTrack[] = ['main', 'sub', 'audio'];

/** A Broadcaster serves at most this many LAN Receivers; the others use the Relay. */
export const MAX_LAN_RECEIVERS: number = 16;

// A Mesh address: machine/process/client, URL-safe characters.
const isAddress = (value: unknown): value is string => (typeof value === 'string') && /^[\w-]{1,64}\/[\w-]{1,16}\/[\w-]{1,64}$/.test(value);

// A WebCodecs codec string: letters, digits and . - _ ; at most 100.
const isCodec = (value: unknown): value is string => (typeof value === 'string') && /^[A-Za-z0-9._-]{1,100}$/.test(value);

/** Returns `undefined` for anything that is not a valid message: it comes from an untrusted client. */
export const parseRelayMessage = (
    text: string,
): TRelayMessage | undefined => {
    let message: unknown;

    try {
        message = JSON.parse(text);
    } catch {
        return undefined;
    }

    if ((typeof message !== 'object') || (message === null)) {
        return undefined;
    }

    const record: Record<string, unknown> = message as Record<string, unknown>;

    if ((record['type'] === 'video-track') && ((record['track'] === 'main') || (record['track'] === 'sub'))) {
        return { type: 'video-track', track: record['track'] };
    }

    // A JWT: base64url parts and dots.
    if ((record['type'] === 'ticket') && (typeof record['ticket'] === 'string') && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(record['ticket']) && (record['ticket'].length <= 4_096)) {
        return { type: 'ticket', ticket: record['ticket'] };
    }

    if (((record['type'] === 'rtc-offer') || (record['type'] === 'rtc-answer')) && (typeof record['sdp'] === 'string') && (record['sdp'].length <= MAX_SDP_LENGTH)) {
        return { type: record['type'], sdp: record['sdp'] };
    }

    if ((record['type'] === 'rtc-unavailable') || (record['type'] === 'rtc-closed')) {
        return { type: record['type'] };
    }

    if ((record['type'] === 'lan-offer') && (typeof record['sdp'] === 'string') && (record['sdp'].length <= MAX_SDP_LENGTH)
        && ((record['track'] === 'main') || (record['track'] === 'sub'))
        && ((record['from'] === undefined) || isAddress(record['from']))) {
        return { type: 'lan-offer', sdp: record['sdp'], track: record['track'], from: record['from'] };
    }

    if ((record['type'] === 'lan-answer') && (typeof record['sdp'] === 'string') && (record['sdp'].length <= MAX_SDP_LENGTH) && isAddress(record['to'])) {
        return { type: 'lan-answer', sdp: record['sdp'], to: record['to'] };
    }

    if ((record['type'] === 'relay-pause') && (typeof record['paused'] === 'boolean')) {
        return { type: 'relay-pause', paused: record['paused'] };
    }

    if ((record['type'] === 'lan-stats') && Array.isArray(record['receivers']) && (record['receivers'].length <= MAX_LAN_RECEIVERS)) {
        const receivers: unknown[] = record['receivers'];

        if (receivers.every((r: unknown): boolean => (typeof r === 'object') && (r !== null) && isAddress((r as Record<string, unknown>)['address']) && Number.isFinite((r as Record<string, unknown>)['kbps']))) {
            return { type: 'lan-stats', receivers: (receivers as { address: string; kbps: number; }[]).map((r) => ({ address: r.address, kbps: r.kbps })) };
        }

        return undefined;
    }

    if ((record['type'] === 'tracks') && (typeof record['tracks'] === 'object') && (record['tracks'] !== null)) {
        const given: Record<string, unknown> = record['tracks'] as Record<string, unknown>;

        if (Object.keys(given).some((key: string): boolean => !TRACKS.includes(key as TTrack) || !isCodec(given[key]))) {
            return undefined;
        }

        return { type: 'tracks', tracks: given as TTrackCodecs };
    }

    return undefined;
};
