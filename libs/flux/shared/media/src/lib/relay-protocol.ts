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
 */
import type { TTrack, TVideoTrack } from './frame';

export type TTrackCodecs = Partial<Record<TTrack, string>>;

export type TRelayMessage =
    | { readonly type: 'tracks'; readonly tracks: TTrackCodecs; }
    | { readonly type: 'video-track'; readonly track: TVideoTrack; }
    | { readonly type: 'ticket'; readonly ticket: string; }
    | { readonly type: 'rtc-offer' | 'rtc-answer'; readonly sdp: string; }
    | { readonly type: 'rtc-unavailable'; };

// An offer with one data channel and a few dozen candidates is a few KiB.
const MAX_SDP_LENGTH = 32 * 1024;

const TRACKS: readonly TTrack[] = ['main', 'sub', 'audio'];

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

    if (record['type'] === 'rtc-unavailable') {
        return { type: 'rtc-unavailable' };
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
