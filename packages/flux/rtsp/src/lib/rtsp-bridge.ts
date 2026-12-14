import type {
    FluxBroadcast,
    IMediaFrame,
} from '@persistica/flux-agent';
import type { Subprocess } from 'bun';
import {
    type IPesPacket,
    STREAM_TYPES,
    TsDemuxer,
} from './ts-demuxer';
import {
    type IAdtsFrame,
    adtsFrames,
    h264Codec,
    h265Codec,
    nalUnits,
} from './codecs';

type TTrack = IMediaFrame['track'];

export interface IRtspBridgeOptions {
    /** The Broadcast, joined as the Broadcaster. */
    readonly broadcast: FluxBroadcast;
    /** The main stream. Its first video stream is the `main` Track, its first AAC audio stream the `audio` Track. */
    readonly main: string;
    /** The sub stream, for the `sub` Track. Its audio is not used. */
    readonly sub?: string;
    /** The ffmpeg executable. Default: `ffmpeg` on the PATH. */
    readonly ffmpeg?: string;
    /** Called when ffmpeg stops or a stream cannot be used. The bridge starts ffmpeg again. */
    readonly onError?: (error: Error) => void;
}

export interface IRtspBridge {
    /** Stops ffmpeg. The Broadcast stays joined. */
    stop(): void;
}

const MIN_RETRY_MS: number = 1_000;
const MAX_RETRY_MS: number = 30_000;

/**
 * Publishes an IP camera as a Broadcast (ADR-0006). ffmpeg reads the streams
 * with `-c copy`, so the camera's H.264 or H.265 video and AAC audio pass
 * through without a re-encode. Each Frame is an Annex B access unit or an
 * ADTS frame, which WebCodecs decodes without a description.
 */
export const startRtspBridge = (
    options: IRtspBridgeOptions,
): IRtspBridge => {
    const tracks: Partial<Record<TTrack, string>> = {};
    const report = (error: Error): void => (options.onError ?? console.error)(error);
    const sources: Source[] = [new Source(options, options.main, 'main', tracks, report)];

    if (options.sub) {
        sources.push(new Source(options, options.sub, 'sub', tracks, report));
    }

    return {
        stop: (): void => sources.forEach((s: Source): void => s.stop()),
    };
};

class Source {
    private process: Subprocess<'ignore', 'pipe', 'pipe'> | undefined;
    private stopped: boolean = false;
    private retryMs: number = MIN_RETRY_MS;
    private timer: ReturnType<typeof setTimeout> | undefined;
    /** Tracks that have had their first keyframe since ffmpeg started. */
    private readonly started: Set<TTrack> = new Set();
    /** Wall clock in microseconds at the first PTS, which maps PTS to Frame timestamps. */
    private clock: { pts: number; us: number; } | undefined;

    constructor(
        private readonly options: IRtspBridgeOptions,
        private readonly url: string,
        private readonly videoTrack: 'main' | 'sub',
        private readonly tracks: Partial<Record<TTrack, string>>,
        private readonly report: (error: Error) => void,
    ) {
        void this.run();
    }

    public stop(): void {
        this.stopped = true;
        clearTimeout(this.timer);
        this.process?.kill();
    }

    /** A method, so that type narrowing does not keep the value across an await. */
    private isStopped(): boolean {
        return this.stopped;
    }

    private async run(): Promise<void> {
        const startedAt: number = Date.now();

        this.started.clear();
        this.clock = undefined;

        const demuxer: TsDemuxer = new TsDemuxer((pes: IPesPacket): void => this.onPes(pes));
        const ffmpeg: string = this.options.ffmpeg ?? 'ffmpeg';
        const audio: boolean = this.videoTrack === 'main' && await this.hasAac(ffmpeg);

        if (this.stopped) {
            return;
        }

        this.process = Bun.spawn([
            ffmpeg, '-hide_banner', '-loglevel', 'error',
            ...(this.url.startsWith('rtsp') ? ['-rtsp_transport', 'tcp'] : []),
            '-i', this.url,
            '-map', '0:v:0', ...(audio ? ['-map', '0:a:0'] : []),
            '-c', 'copy',
            // Parameter sets on every keyframe, so a new Receiver can decode at once.
            '-bsf:v', 'dump_extra=freq=keyframe',
            '-f', 'mpegts', '-muxdelay', '0', '-flush_packets', '1', 'pipe:1',
        ], { stdio: ['ignore', 'pipe', 'pipe'] });

        const stderr: Promise<string> = new Response(this.process.stderr).text();

        for await (const chunk of this.process.stdout) {
            demuxer.push(chunk);
        }
        demuxer.flush();

        const code: number = await this.process.exited;

        if (this.isStopped()) {
            return;
        }

        this.report(new Error(`ffmpeg stopped (code ${code}) for the ${this.videoTrack} stream: ${(await stderr).trim().split('\n').at(-1) ?? ''}`));
        this.retryMs = Date.now() - startedAt > MAX_RETRY_MS ? MIN_RETRY_MS : Math.min(this.retryMs * 2, MAX_RETRY_MS);
        this.timer = setTimeout((): void => void this.run(), this.retryMs);
    }

    /** True when the first audio stream is AAC, the only audio codec that MPEG-TS and WebCodecs both take. */
    private async hasAac(
        ffmpeg: string,
    ): Promise<boolean> {
        const ffprobe: string = ffmpeg.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1');
        const probe: Subprocess<'ignore', 'pipe', 'ignore'> = Bun.spawn([
            ffprobe, '-v', 'error',
            ...(this.url.startsWith('rtsp') ? ['-rtsp_transport', 'tcp'] : []),
            '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', this.url,
        ], { stdio: ['ignore', 'pipe', 'ignore'] });
        // MPEG-TS input lists each stream twice: take the first line.
        const codec: string = (await new Response(probe.stdout).text()).trim().split(/\s+/)[0];

        if (codec !== '' && codec !== 'aac') {
            this.report(new Error(`The audio is ${codec}, not AAC: the Broadcast has no audio Track`));
        }

        return codec === 'aac';
    }

    private onPes(
        pes: IPesPacket,
    ): void {
        this.clock ??= { pts: pes.pts, us: Date.now() * 1_000 };

        const timestamp: number = this.clock.us + Math.round((pes.pts - this.clock.pts) * 100 / 9);

        if (pes.streamType === STREAM_TYPES.aac) {
            adtsFrames(pes.data).forEach((frame: IAdtsFrame, i: number): void => {
                this.announce('audio', frame.codec);
                this.send('audio', true, timestamp + Math.round(i * 1024 * 1e6 / frame.sampleRate), frame.data);
            });

            return;
        }

        const h265: boolean = pes.streamType === STREAM_TYPES.h265;
        const keyframe: boolean = nalUnits(pes.data).some((n: Uint8Array): boolean => h265
            ? (((n[0] >> 1) & 0x3f) >= 16 && ((n[0] >> 1) & 0x3f) <= 21)
            : ((n[0] & 0x1f) === 5));

        if (keyframe) {
            const codec: string | undefined = h265 ? h265Codec(pes.data) : h264Codec(pes.data);

            if (codec) {
                this.announce(this.videoTrack, codec);
            }
        }

        this.send(this.videoTrack, keyframe, timestamp, pes.data);
    }

    private announce(
        track: TTrack,
        codec: string,
    ): void {
        if (this.tracks[track] !== codec) {
            this.tracks[track] = codec;
            this.options.broadcast.setTracks({ ...this.tracks });
        }
    }

    private send(
        track: TTrack,
        keyframe: boolean,
        timestamp: number,
        data: Uint8Array,
    ): void {
        // Each Track starts with a keyframe whose codec is announced.
        if (!this.started.has(track)) {
            if (!keyframe || !this.tracks[track]) {
                return;
            }
            this.started.add(track);
        }

        this.options.broadcast.sendFrame({ track, keyframe, timestamp, data });
    }
}
