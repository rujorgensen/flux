import { describe, expect, it } from 'bun:test';
import { decodeFrame, encodeFrame, type IFrame, type TTrack } from './frame';
import { KeyframeCache } from './keyframe-cache';

const LIMIT: number = 1_000_000;
import { ReceiverGate, type TCongestion } from './receiver-gate';

// 'K' is a keyframe, 'd' a delta frame.
function f(
    track: TTrack,
    kind: 'K' | 'd',
): { track: TTrack; keyframe: boolean } {
    return { track, keyframe: kind === 'K' };
}

/** A gate that has already started on `videoTrack` and on audio. */
function started(
    videoTrack: 'main' | 'sub',
): ReceiverGate {
    const gate: ReceiverGate = new ReceiverGate(videoTrack);
    gate.admit(f(videoTrack, 'K'), 'clear');
    gate.admit(f('audio', 'K'), 'clear');

    return gate;
}

describe('ReceiverGate', () => {
    describe('a new Receiver', () => {
        it('waits for a keyframe before it gets video', () => {
            const gate: ReceiverGate = new ReceiverGate('main');

            expect(gate.admit(f('main', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('main', 'K'), 'clear')).toBe(true);
            expect(gate.admit(f('main', 'd'), 'clear')).toBe(true);
        });

        it('waits for a keyframe before it gets audio', () => {
            const gate: ReceiverGate = new ReceiverGate('main');

            expect(gate.admit(f('audio', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('audio', 'K'), 'clear')).toBe(true);
        });

        it('gets only its own video track', () => {
            const gate: ReceiverGate = new ReceiverGate('sub');

            expect(gate.admit(f('main', 'K'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
            expect(gate.admit(f('main', 'd'), 'clear')).toBe(false);
        });

        it('starts at once from the keyframe cache', () => {
            const cache: KeyframeCache = new KeyframeCache(LIMIT);
            const frames: IFrame[] = [
                f('main', 'd'), f('main', 'K'), f('main', 'd'), f('main', 'd'),
            ].map(({ track, keyframe }, i: number): IFrame =>
                decodeFrame(encodeFrame({ track, keyframe, timestamp: i }, new Uint8Array())));
            frames.forEach((frame: IFrame): void => cache.add(frame));

            const gate: ReceiverGate = new ReceiverGate('main');
            const sent: boolean[] = cache.frames('main').map((frame: IFrame): boolean => gate.admit(frame, 'clear'));

            expect(sent).toEqual([true, true, true]);
            expect(gate.admit(f('main', 'd'), 'clear')).toBe(true);
        });
    });

    describe('drop to the next keyframe', () => {
        it('skips delta frames after a drop until the next keyframe', () => {
            const gate: ReceiverGate = started('sub');

            expect(gate.admit(f('sub', 'd'), 'congested')).toBe(false);
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(true);
        });

        it('drops a keyframe that arrives while congested, and waits for the next one', () => {
            const gate: ReceiverGate = started('sub');

            expect(gate.admit(f('sub', 'K'), 'congested')).toBe(false);
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
        });

        it('does not drop anything while clear', () => {
            const gate: ReceiverGate = started('main');
            const sent: boolean[] = (['d', 'd', 'K', 'd'] as const).map((kind): boolean => gate.admit(f('main', kind), 'clear'));

            expect(sent).toEqual([true, true, true, true]);
        });
    });

    describe('drop video before audio', () => {
        const audioSent = (congestion: TCongestion): boolean => started('main').admit(f('audio', 'K'), congestion);
        const videoSent = (congestion: TCongestion): boolean => started('main').admit(f('main', 'd'), congestion);

        it('sends both when clear', () => {
            expect([videoSent('clear'), audioSent('clear')]).toEqual([true, true]);
        });

        it('drops video and keeps audio when congested', () => {
            expect([videoSent('congested'), audioSent('congested')]).toEqual([false, true]);
        });

        it('drops both when saturated', () => {
            expect([videoSent('saturated'), audioSent('saturated')]).toEqual([false, false]);
        });

        it('makes audio wait for a keyframe after an audio drop', () => {
            const gate: ReceiverGate = started('main');

            expect(gate.admit(f('audio', 'K'), 'saturated')).toBe(false);
            expect(gate.admit(f('audio', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('audio', 'K'), 'clear')).toBe(true);
        });

        it('does not make video wait when only audio was saturated earlier', () => {
            const gate: ReceiverGate = started('sub');
            gate.admit(f('audio', 'K'), 'saturated');

            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(true);
        });
    });

    describe('switch from main to sub', () => {
        it('moves a congested Receiver to sub at the next sub keyframe', () => {
            const gate: ReceiverGate = started('main');

            expect(gate.admit(f('main', 'd'), 'congested')).toBe(false);
            expect(gate.videoTrack).toBe('main');

            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
            expect(gate.videoTrack).toBe('sub');

            expect(gate.admit(f('main', 'K'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(true);
        });

        it('keeps main going after its next keyframe until the sub keyframe arrives', () => {
            const gate: ReceiverGate = started('main');
            gate.admit(f('main', 'd'), 'congested');

            expect(gate.admit(f('main', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('main', 'K'), 'clear')).toBe(true);
            expect(gate.admit(f('main', 'd'), 'clear')).toBe(true);
            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
            expect(gate.admit(f('main', 'd'), 'clear')).toBe(false);
        });

        it('does not switch at a sub keyframe that is dropped for congestion', () => {
            const gate: ReceiverGate = started('main');
            gate.admit(f('main', 'd'), 'congested');

            expect(gate.admit(f('sub', 'K'), 'congested')).toBe(false);
            expect(gate.videoTrack).toBe('main');
            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
            expect(gate.videoTrack).toBe('sub');
        });

        it('does not switch when only audio is dropped', () => {
            const gate: ReceiverGate = started('main');
            gate.admit(f('audio', 'K'), 'saturated');

            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(false);
            expect(gate.videoTrack).toBe('main');
        });

        it('stays on sub when sub is congested', () => {
            const gate: ReceiverGate = started('sub');
            gate.admit(f('sub', 'd'), 'congested');

            expect(gate.admit(f('main', 'K'), 'clear')).toBe(false);
            expect(gate.videoTrack).toBe('sub');
        });
    });

    describe('requestVideoTrack', () => {
        it('moves back to main at a main keyframe', () => {
            const gate: ReceiverGate = started('sub');
            gate.requestVideoTrack('main');

            expect(gate.admit(f('main', 'd'), 'clear')).toBe(false);
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(true);
            expect(gate.admit(f('main', 'K'), 'clear')).toBe(true);
            expect(gate.videoTrack).toBe('main');
            expect(gate.admit(f('sub', 'd'), 'clear')).toBe(false);
        });

        it('cancels a pending switch when the current track is requested', () => {
            const gate: ReceiverGate = started('main');
            gate.requestVideoTrack('sub');
            gate.requestVideoTrack('main');

            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(false);
            expect(gate.videoTrack).toBe('main');
        });

        it('lets a Receiver choose sub on purpose', () => {
            const gate: ReceiverGate = started('main');
            gate.requestVideoTrack('sub');

            expect(gate.admit(f('sub', 'K'), 'clear')).toBe(true);
            expect(gate.videoTrack).toBe('sub');
        });
    });
});
