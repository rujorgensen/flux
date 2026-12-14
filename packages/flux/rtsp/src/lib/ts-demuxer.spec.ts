import {
    describe,
    it,
    expect,
} from 'bun:test';
import {
    type IPesPacket,
    STREAM_TYPES,
    TsDemuxer,
} from './ts-demuxer';
import {
    adtsFrames,
    h264Codec,
    h265Codec,
} from './codecs';

/** Demuxes a fixture in 1000-byte chunks, which split TS packets. */
const demux = async (
    name: string,
): Promise<IPesPacket[]> => {
    const packets: IPesPacket[] = [];
    const demuxer: TsDemuxer = new TsDemuxer((p: IPesPacket): number => packets.push(p));
    const data: Uint8Array = new Uint8Array(await Bun.file(new URL(`../fixtures/${name}`, import.meta.url)).arrayBuffer());

    for (let i: number = 0; i < data.length; i += 1_000) {
        demuxer.push(data.subarray(i, i + 1_000));
    }
    demuxer.flush();

    return packets;
};

// The fixtures are 2 s of ffmpeg testsrc at 10 fps with a keyframe each second; h264-aac.mpegts has 48 kHz AAC-LC.
describe('TsDemuxer', () => {
    it('gives every H.264 access unit and the AAC frames, with the codec strings that ffprobe reports', async () => {
        const packets: IPesPacket[] = await demux('h264-aac.mpegts');
        const video: IPesPacket[] = packets.filter((p: IPesPacket): boolean => p.streamType === STREAM_TYPES.h264);
        const audio: IPesPacket[] = packets.filter((p: IPesPacket): boolean => p.streamType === STREAM_TYPES.aac);

        expect(video).toHaveLength(20);
        // Main profile, level 1.0.
        expect(h264Codec(video[0].data)).toBe('avc1.4d400a');
        expect(h264Codec(video[1].data)).toBeUndefined();
        expect(adtsFrames(audio[0].data)[0].codec).toBe('mp4a.40.2');
        expect(adtsFrames(audio[0].data)[0].sampleRate).toBe(48_000);
        // About 2 s of 1024-sample frames.
        expect(audio.flatMap((p: IPesPacket) => adtsFrames(p.data)).length).toBeGreaterThanOrEqual(93);
        // 10 fps in 90 kHz units: 2 s spans 19 frame intervals.
        const pts: number[] = video.map((p: IPesPacket): number => p.pts).sort((a: number, b: number): number => a - b);

        expect(pts.at(-1)! - pts[0]).toBe(19 * 9_000);
    });

    it('gives the H.265 codec string', async () => {
        const video: IPesPacket[] = await demux('h265.mpegts');

        expect(video).toHaveLength(20);
        // Main profile, Main tier, level 1.0, progressive and frame-only.
        expect(h265Codec(video[0].data)).toBe('hev1.1.6.L30.90');
    });

    it('unwraps the 33-bit PTS', () => {
        const packets: IPesPacket[] = [];
        const demuxer: TsDemuxer = new TsDemuxer((p: IPesPacket): number => packets.push(p));
        const unwrap = (pts: number): number => (demuxer as unknown as { unwrap(pid: number, pts: number): number; }).unwrap(256, pts);

        expect(unwrap(2 ** 33 - 9_000)).toBe(2 ** 33 - 9_000);
        expect(unwrap(0)).toBe(2 ** 33);
        expect(unwrap(9_000)).toBe(2 ** 33 + 9_000);
    });
});
