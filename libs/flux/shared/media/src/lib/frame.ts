/**
 * Frame wire format (ADR-0006). A clear-text header that the Media Relay reads,
 * then the opaque payload. Flux never looks inside the payload. It can be
 * end-to-end encrypted by the Broadcaster.
 *
 *  offset  size  field
 *  0       1     format version
 *  1       1     track (0 main, 1 sub, 2 audio)
 *  2       1     flags (bit 0: keyframe)
 *  3       8     timestamp, microseconds, unsigned big-endian
 *  11      4     payload size in bytes, unsigned big-endian
 *  15      n     payload
 */

export type TTrack = 'main' | 'sub' | 'audio';
export type TVideoTrack = Exclude<TTrack, 'audio'>;

export interface IFrameHeader {
    readonly track: TTrack;
    readonly keyframe: boolean;
    /** Microseconds, as in WebCodecs `EncodedVideoChunk.timestamp`. */
    readonly timestamp: number;
    /** Payload size in bytes. */
    readonly size: number;
}

export interface IFrame extends IFrameHeader {
    /** The payload, a view into `bytes` (no copy). */
    readonly payload: Uint8Array;
    /** The complete wire frame. The Relay forwards it unchanged. */
    readonly bytes: Uint8Array;
}

export const FRAME_FORMAT_VERSION = 1;
export const FRAME_HEADER_SIZE = 15;

const TRACKS: readonly TTrack[] = ['main', 'sub', 'audio'];
const KEYFRAME_FLAG = 0b1;

export function encodeFrame(
    frame: Omit<IFrameHeader, 'size'>,
    payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
    if (!Number.isSafeInteger(frame.timestamp) || frame.timestamp < 0) {
        throw new RangeError(`Frame timestamp must be a non-negative safe integer, got ${frame.timestamp}`);
    }

    const bytes = new Uint8Array(FRAME_HEADER_SIZE + payload.byteLength);
    const view = new DataView(bytes.buffer);

    view.setUint8(0, FRAME_FORMAT_VERSION);
    view.setUint8(1, TRACKS.indexOf(frame.track));
    view.setUint8(2, frame.keyframe ? KEYFRAME_FLAG : 0);
    view.setBigUint64(3, BigInt(frame.timestamp));
    view.setUint32(11, payload.byteLength);
    bytes.set(payload, FRAME_HEADER_SIZE);

    return bytes;
}

/**
 * Reads a wire frame. The bytes come from an untrusted Client, so every field
 * is checked. Throws a `RangeError` on a malformed frame.
 */
export function decodeFrame(
    bytes: Uint8Array,
): IFrame {
    if (bytes.byteLength < FRAME_HEADER_SIZE) {
        throw new RangeError(`Frame is ${bytes.byteLength} bytes, shorter than its ${FRAME_HEADER_SIZE}-byte header`);
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const version = view.getUint8(0);
    if (version !== FRAME_FORMAT_VERSION) {
        throw new RangeError(`Unsupported frame format version ${version}`);
    }

    const track: TTrack | undefined = TRACKS.at(view.getUint8(1));
    if (track === undefined) {
        throw new RangeError(`Unknown track ${view.getUint8(1)}`);
    }

    const timestamp = Number(view.getBigUint64(3));
    if (!Number.isSafeInteger(timestamp)) {
        throw new RangeError('Frame timestamp is larger than a safe integer');
    }

    const size = view.getUint32(11);
    if (size !== bytes.byteLength - FRAME_HEADER_SIZE) {
        throw new RangeError(`Frame header says ${size} payload bytes, but ${bytes.byteLength - FRAME_HEADER_SIZE} arrived`);
    }

    return {
        track,
        keyframe: (view.getUint8(2) & KEYFRAME_FLAG) !== 0,
        timestamp,
        size,
        payload: bytes.subarray(FRAME_HEADER_SIZE),
        bytes,
    };
}
