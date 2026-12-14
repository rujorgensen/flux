import type { TTrack, TVideoTrack } from './frame';

/** How a Member's Frames travel to and from the Relay. */
export type TMediaPathName = 'webrtc' | 'websocket' | 'lan';

export interface ITrackStats {
    /** As the Broadcaster announced it, for example `avc1.640028`. */
    readonly codec?: string;
    readonly kbps: number;
    readonly fps: number;
}

/**
 * What the Relay measured on one Broadcast over the last interval (FLUX-29).
 * The Portal shows it; the counters are the metering.
 */
export interface IBroadcastStats {
    readonly networkId: string;
    readonly broadcast: string;
    /** ISO time of the end of the interval. */
    readonly at: string;
    readonly broadcaster?: {
        readonly address: string;
        readonly path: TMediaPathName;
        readonly tracks: Partial<Record<TTrack, ITrackStats>>;
        /** The main Track is over the network's ingest limit: the Relay drops it. */
        readonly mainDropped: boolean;
    };
    readonly receivers: readonly {
        readonly address: string;
        readonly path: TMediaPathName;
        /** The video Track the Receiver gets now. */
        readonly track: TVideoTrack;
        readonly kbps: number;
        /** Frames of its Tracks that the Relay did not send, because its path was too slow. */
        readonly dropped: number;
    }[];
    /** Counters over the interval. */
    readonly egressBytes: number;
    readonly receiverSeconds: number;
    readonly cacheByteSeconds: number;
}
