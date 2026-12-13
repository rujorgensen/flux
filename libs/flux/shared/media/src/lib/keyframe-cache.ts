import type { IFrame, TTrack } from './frame';

interface ITrackCache {
    readonly frames: IFrame[];
    bytes: number;
}

/**
 * Keeps, per Track, the Frames since the last Keyframe (ADR-0006). A new
 * Receiver gets them first, so the picture shows at once.
 *
 * Frames come from an untrusted Client, so each Track has a byte limit. A Track
 * that goes over it is dropped until its next Keyframe.
 */
export class KeyframeCache {
    private readonly tracks: Map<TTrack, ITrackCache> = new Map();

    constructor(
        private readonly maxBytesPerTrack: number,
    ) {}

    add(
        frame: IFrame,
    ): void {
        const cache: ITrackCache | undefined = frame.keyframe
            ? { frames: [], bytes: 0 }
            : this.tracks.get(frame.track);

        // A delta Frame without its Keyframe cannot be decoded: do not keep it.
        if (cache === undefined) {
            return;
        }

        cache.bytes += frame.bytes.byteLength;
        if (cache.bytes > this.maxBytesPerTrack) {
            this.tracks.delete(frame.track);

            return;
        }

        cache.frames.push(frame);
        this.tracks.set(frame.track, cache);
    }

    frames(
        track: TTrack,
    ): readonly IFrame[] {
        return this.tracks.get(track)?.frames ?? [];
    }

    /** Call when the Broadcaster goes offline. */
    clear(): void {
        this.tracks.clear();
    }
}
