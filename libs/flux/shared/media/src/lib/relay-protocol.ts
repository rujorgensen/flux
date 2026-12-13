/**
 * Text messages on a Media Relay socket (ADR-0006). Frames travel as binary
 * messages in the Frame format; these JSON messages carry the rest.
 *
 * - `tracks`: Broadcaster → Relay → Receivers. The codec of each Track, as-is
 *   (for example `avc1.640028`). Flux never converts it.
 * - `video-track`: Receiver → Relay. Asks for the main or the sub video Track.
 * - `ticket`: Member → Relay. A new ticket from the Mesh, before the one of
 *   the socket expires. The Relay closes the socket when its ticket expires.
 */
import type { TTrack, TVideoTrack } from './frame';

export type TTrackCodecs = Partial<Record<TTrack, string>>;

export type TRelayMessage =
    | { readonly type: 'tracks'; readonly tracks: TTrackCodecs; }
    | { readonly type: 'video-track'; readonly track: TVideoTrack; }
    | { readonly type: 'ticket'; readonly ticket: string; };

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

    if ((record['type'] === 'tracks') && (typeof record['tracks'] === 'object') && (record['tracks'] !== null)) {
        const given: Record<string, unknown> = record['tracks'] as Record<string, unknown>;

        if (Object.keys(given).some((key: string): boolean => !TRACKS.includes(key as TTrack) || !isCodec(given[key]))) {
            return undefined;
        }

        return { type: 'tracks', tracks: given as TTrackCodecs };
    }

    return undefined;
};
