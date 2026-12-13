import { describe, expect, it } from 'bun:test';
import { decodeFrame, encodeFrame, FRAME_HEADER_SIZE } from './frame';

const payload: Uint8Array = new Uint8Array([1, 2, 3, 4, 5]);

describe('frame format', () => {
    it('round-trips the header and the payload', () => {
        const bytes: Uint8Array = encodeFrame({ track: 'sub', keyframe: true, timestamp: 2 ** 53 - 1 }, payload);
        const frame = decodeFrame(bytes);

        expect(frame.track).toBe('sub');
        expect(frame.keyframe).toBe(true);
        expect(frame.timestamp).toBe(2 ** 53 - 1);
        expect(frame.size).toBe(payload.byteLength);
        expect(frame.payload).toEqual(payload);
        expect(frame.bytes).toBe(bytes);
    });

    it('round-trips every track and both keyframe values', () => {
        for (const track of ['main', 'sub', 'audio'] as const) {
            for (const keyframe of [true, false]) {
                const frame = decodeFrame(encodeFrame({ track, keyframe, timestamp: 0 }, payload));

                expect({ track: frame.track, keyframe: frame.keyframe }).toEqual({ track, keyframe });
            }
        }
    });

    it('keeps the header in clear text when the payload is opaque bytes', () => {
        const bytes: Uint8Array = encodeFrame({ track: 'main', keyframe: true, timestamp: 1_000 }, payload);

        expect(bytes.byteLength).toBe(FRAME_HEADER_SIZE + payload.byteLength);
        expect(bytes.subarray(FRAME_HEADER_SIZE)).toEqual(payload);
    });

    it('accepts an empty payload', () => {
        expect(decodeFrame(encodeFrame({ track: 'audio', keyframe: true, timestamp: 0 }, new Uint8Array())).size).toBe(0);
    });

    it('decodes a frame that sits at an offset in a larger buffer', () => {
        const bytes: Uint8Array = encodeFrame({ track: 'audio', keyframe: false, timestamp: 42 }, payload);
        const larger: Uint8Array = new Uint8Array(bytes.byteLength + 7);
        larger.set(bytes, 7);

        const frame = decodeFrame(larger.subarray(7));

        expect(frame.timestamp).toBe(42);
        expect(frame.payload).toEqual(payload);
    });

    it('rejects a negative or fractional timestamp', () => {
        expect(() => encodeFrame({ track: 'main', keyframe: true, timestamp: -1 }, payload)).toThrow(RangeError);
        expect(() => encodeFrame({ track: 'main', keyframe: true, timestamp: 1.5 }, payload)).toThrow(RangeError);
    });

    describe('rejects a malformed frame', () => {
        const valid = (): Uint8Array => encodeFrame({ track: 'main', keyframe: true, timestamp: 1 }, payload);

        it('shorter than the header', () => {
            expect(() => decodeFrame(new Uint8Array(FRAME_HEADER_SIZE - 1))).toThrow(RangeError);
        });

        it('with an unknown format version', () => {
            const bytes: Uint8Array = valid();
            bytes[0] = 99;

            expect(() => decodeFrame(bytes)).toThrow(/version/);
        });

        it('with an unknown track', () => {
            const bytes: Uint8Array = valid();
            bytes[1] = 3;

            expect(() => decodeFrame(bytes)).toThrow(/track/);
        });

        it('with a timestamp above the safe integer range', () => {
            const bytes: Uint8Array = valid();
            bytes.fill(0xff, 3, 11);

            expect(() => decodeFrame(bytes)).toThrow(/timestamp/);
        });

        it('with a size that does not match the payload', () => {
            expect(() => decodeFrame(valid().subarray(0, -1))).toThrow(/payload bytes/);

            const longer: Uint8Array = new Uint8Array(valid().byteLength + 1);
            longer.set(valid());
            expect(() => decodeFrame(longer)).toThrow(/payload bytes/);
        });
    });
});
