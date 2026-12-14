import { describe, expect, it } from 'bun:test';
import { encodeFrame } from './frame';
import { FrameChunker, FrameReassembler, MAX_CHUNK_BYTES } from './frame-chunks';

const frameOf = (
    track: 'main' | 'sub' | 'audio',
    size: number,
): Uint8Array => encodeFrame({ track, keyframe: false, timestamp: 0 }, new Uint8Array(size).map((_, i: number) => i % 251));

describe('frame chunks', () => {
    it('splits a large Frame into chunks that fit a data channel message and joins them in any order', () => {
        const frame: Uint8Array = frameOf('main', 1_000_000);
        const chunks: Uint8Array[] = new FrameChunker().chunk(frame);
        const reassembler: FrameReassembler = new FrameReassembler();

        expect(chunks.length).toBe(16);
        expect(chunks.every((chunk: Uint8Array) => chunk.byteLength <= MAX_CHUNK_BYTES)).toBe(true);

        const results = chunks.reverse().map((chunk: Uint8Array) => reassembler.push(chunk));

        expect(results.slice(0, -1).every((result) => result === undefined)).toBe(true);
        expect(results.at(-1)).toEqual(frame);
    });

    it('loses a Frame with a missing chunk, and still delivers the next', () => {
        const chunker: FrameChunker = new FrameChunker();
        const reassembler: FrameReassembler = new FrameReassembler();
        const [first] = chunker.chunk(frameOf('main', 100_000));
        const next: Uint8Array = frameOf('main', 10);

        expect(reassembler.push(first as Uint8Array)).toBeUndefined();
        expect(reassembler.push(chunker.chunk(next)[0] as Uint8Array)).toEqual(next);
    });

    it('drops malformed chunks', () => {
        const reassembler: FrameReassembler = new FrameReassembler();

        expect(reassembler.push(new Uint8Array(4))).toBeUndefined();
        // Index 2 of 2.
        expect(reassembler.push(new Uint8Array([0, 0, 0, 1, 0, 2, 0, 2, 1]))).toBeUndefined();
        // 0 chunks.
        expect(reassembler.push(new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0, 1]))).toBeUndefined();
    });
});
