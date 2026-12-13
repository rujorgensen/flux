import type { IFrameHeader, TTrack, TVideoTrack } from './frame';

/**
 * How full the path to one Receiver is. The transport adapter measures it
 * (for example from `bufferedAmount`).
 *
 * - `clear`: send every Frame.
 * - `congested`: drop video, keep audio.
 * - `saturated`: drop audio too.
 */
export type TCongestion = 'clear' | 'congested' | 'saturated';

/**
 * Decides, per Receiver, which Frames to send (ADR-0006, "Slow receivers").
 *
 * - A dropped Frame makes its Track wait for the next Keyframe, because the
 *   delta Frames after a gap cannot be decoded.
 * - The Receiver gets one video Track. A switch to the other video Track
 *   happens only at a Keyframe of that Track. Until then, the current Track
 *   continues.
 * - When video on the main Track is dropped, the Receiver moves to the sub
 *   Track. The gate never moves a Receiver back to main by itself; the caller
 *   does that with `requestVideoTrack('main')`.
 * - Video is dropped before audio.
 *
 * A new Receiver waits for a Keyframe on every Track. To show the picture at
 * once, pass the `KeyframeCache` Frames through `admit` first.
 */
export class ReceiverGate {
    private currentVideoTrack: TVideoTrack;
    private pendingVideoTrack: TVideoTrack | undefined;
    private readonly waitingForKeyframe: Set<TTrack> = new Set(['main', 'sub', 'audio']);

    constructor(
        videoTrack: TVideoTrack,
    ) {
        this.currentVideoTrack = videoTrack;
    }

    /** The video Track the Receiver gets now. */
    get videoTrack(): TVideoTrack {
        return this.currentVideoTrack;
    }

    /** Switches to `track` at its next Keyframe that is sent. */
    requestVideoTrack(
        track: TVideoTrack,
    ): void {
        this.pendingVideoTrack = track === this.currentVideoTrack ? undefined : track;
    }

    /** Returns `true` when the Frame must be sent to this Receiver. */
    admit(
        frame: Pick<IFrameHeader, 'track' | 'keyframe'>,
        congestion: TCongestion,
    ): boolean {
        if (frame.track === 'audio') {
            return this.pass(frame, congestion === 'saturated');
        }

        const dropVideo: boolean = congestion !== 'clear';

        if (frame.track === this.pendingVideoTrack) {
            if (!frame.keyframe || dropVideo) {
                return false;
            }

            this.currentVideoTrack = frame.track;
            this.pendingVideoTrack = undefined;
            this.waitingForKeyframe.delete(frame.track);

            return true;
        }

        if (frame.track !== this.currentVideoTrack) {
            return false;
        }

        if (dropVideo && this.currentVideoTrack === 'main') {
            this.pendingVideoTrack = 'sub';
        }

        return this.pass(frame, dropVideo);
    }

    private pass(
        frame: Pick<IFrameHeader, 'track' | 'keyframe'>,
        drop: boolean,
    ): boolean {
        if (drop) {
            this.waitingForKeyframe.add(frame.track);

            return false;
        }

        if (this.waitingForKeyframe.has(frame.track)) {
            if (!frame.keyframe) {
                return false;
            }

            this.waitingForKeyframe.delete(frame.track);
        }

        return true;
    }
}
