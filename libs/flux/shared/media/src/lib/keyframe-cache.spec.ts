import { describe, expect, it } from 'bun:test';
import { decodeFrame, encodeFrame, type IFrame, type TTrack } from './frame';
import { KeyframeCache } from './keyframe-cache';

const LIMIT: number = 1_000_000;

function frame(
    track: TTrack,
    keyframe: boolean,
    timestamp: number,
): IFrame {
    return decodeFrame(encodeFrame({ track, keyframe, timestamp }, new Uint8Array([timestamp])));
}

const timestamps = (frames: readonly IFrame[]): number[] => frames.map((f: IFrame): number => f.timestamp);

describe('KeyframeCache', () => {
    it('is empty for a track without frames', () => {
        expect(new KeyframeCache(LIMIT).frames('main')).toEqual([]);
    });

    it('keeps the frames since the last keyframe, in order', () => {
        const cache: KeyframeCache = new KeyframeCache(LIMIT);
        cache.add(frame('main', true, 1));
        cache.add(frame('main', false, 2));
        cache.add(frame('main', false, 3));

        expect(timestamps(cache.frames('main'))).toEqual([1, 2, 3]);
    });

    it('starts again at a new keyframe', () => {
        const cache: KeyframeCache = new KeyframeCache(LIMIT);
        cache.add(frame('main', true, 1));
        cache.add(frame('main', false, 2));
        cache.add(frame('main', true, 3));
        cache.add(frame('main', false, 4));

        expect(timestamps(cache.frames('main'))).toEqual([3, 4]);
    });

    it('ignores delta frames that arrive before any keyframe', () => {
        const cache: KeyframeCache = new KeyframeCache(LIMIT);
        cache.add(frame('main', false, 1));
        cache.add(frame('main', true, 2));

        expect(timestamps(cache.frames('main'))).toEqual([2]);
    });

    it('keeps each track separately', () => {
        const cache: KeyframeCache = new KeyframeCache(LIMIT);
        cache.add(frame('main', true, 1));
        cache.add(frame('sub', true, 2));
        cache.add(frame('audio', true, 3));
        cache.add(frame('main', false, 4));
        cache.add(frame('sub', true, 5));

        expect(timestamps(cache.frames('main'))).toEqual([1, 4]);
        expect(timestamps(cache.frames('sub'))).toEqual([5]);
        expect(timestamps(cache.frames('audio'))).toEqual([3]);
    });

    it('is empty after clear, until the next keyframe', () => {
        const cache: KeyframeCache = new KeyframeCache(LIMIT);
        cache.add(frame('main', true, 1));
        cache.add(frame('audio', true, 2));
        cache.clear();
        cache.add(frame('main', false, 3));

        expect(cache.frames('main')).toEqual([]);
        expect(cache.frames('audio')).toEqual([]);

        cache.add(frame('main', true, 4));
        expect(timestamps(cache.frames('main'))).toEqual([4]);
    });

    it('keeps the wire bytes so the Relay can forward them unchanged', () => {
        const cache: KeyframeCache = new KeyframeCache(LIMIT);
        const keyframe: IFrame = frame('main', true, 1);
        cache.add(keyframe);

        expect(cache.frames('main')[0]?.bytes).toBe(keyframe.bytes);
    });

    describe('byte limit per track', () => {
        // Each test frame is 16 bytes: two fit in 40, three do not.
        const SMALL_LIMIT: number = 40;

        it('drops a track that goes over the limit, until its next keyframe', () => {
            const cache: KeyframeCache = new KeyframeCache(SMALL_LIMIT);
            cache.add(frame('main', true, 1));
            cache.add(frame('main', false, 2));
            expect(timestamps(cache.frames('main'))).toEqual([1, 2]);

            cache.add(frame('main', false, 3));
            expect(cache.frames('main')).toEqual([]);

            cache.add(frame('main', false, 4));
            expect(cache.frames('main')).toEqual([]);

            cache.add(frame('main', true, 5));
            expect(timestamps(cache.frames('main'))).toEqual([5]);
        });

        it('counts the bytes again from each keyframe', () => {
            const cache: KeyframeCache = new KeyframeCache(SMALL_LIMIT);
            for (let t: number = 1; t <= 6; t++) {
                cache.add(frame('main', t % 2 === 1, t));
            }

            expect(timestamps(cache.frames('main'))).toEqual([5, 6]);
        });

        it('does not drop the other tracks', () => {
            const cache: KeyframeCache = new KeyframeCache(SMALL_LIMIT);
            cache.add(frame('sub', true, 1));
            cache.add(frame('main', true, 2));
            cache.add(frame('main', false, 3));
            cache.add(frame('main', false, 4));

            expect(timestamps(cache.frames('sub'))).toEqual([1]);
        });

        it('does not keep a keyframe that is larger than the limit', () => {
            const cache: KeyframeCache = new KeyframeCache(SMALL_LIMIT);
            cache.add(frame('main', true, 1));
            cache.add(decodeFrame(encodeFrame({ track: 'main', keyframe: true, timestamp: 2 }, new Uint8Array(SMALL_LIMIT))));

            expect(cache.frames('main')).toEqual([]);
        });
    });
});
