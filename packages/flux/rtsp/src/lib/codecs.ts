/**
 * Codec strings (RFC 6381, as WebCodecs takes them) from the Annex B
 * parameter sets and ADTS headers in the stream, and ADTS frame splitting.
 */

/** The NAL units of an Annex B access unit, without start codes. */
export const nalUnits = (
    data: Uint8Array,
): Uint8Array[] => {
    const units: Uint8Array[] = [];
    let start: number = -1;

    for (let i: number = 0; i + 2 < data.length; i++) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
            if (start >= 0) {
                // A 4-byte start code leaves a zero at the end of the last unit.
                units.push(data.subarray(start, data[i - 1] === 0 ? i - 1 : i));
            }
            start = i + 3;
            i += 2;
        }
    }

    if (start >= 0 && start < data.length) {
        units.push(data.subarray(start));
    }

    return units;
};

/** Removes the emulation prevention bytes (00 00 03). */
const rbsp = (
    nal: Uint8Array,
): Uint8Array => {
    const out: number[] = [];

    for (let i: number = 0; i < nal.length; i++) {
        if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) {
            continue;
        }
        out.push(nal[i]);
    }

    return new Uint8Array(out);
};

const hex = (
    n: number,
): string => n.toString(16).padStart(2, '0');

/** `avc1.PPCCLL` from the SPS, or undefined without one. */
export const h264Codec = (
    accessUnit: Uint8Array,
): string | undefined => {
    const sps: Uint8Array | undefined = nalUnits(accessUnit).find((n: Uint8Array): boolean => (n[0] & 0x1f) === 7);

    return sps && sps.length >= 4 ? `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}` : undefined;
};

/** `hev1.P.C.TL.B` (ISO/IEC 14496-15 annex E) from the SPS, or undefined without one. */
export const h265Codec = (
    accessUnit: Uint8Array,
): string | undefined => {
    const nal: Uint8Array | undefined = nalUnits(accessUnit).find((n: Uint8Array): boolean => ((n[0] >> 1) & 0x3f) === 33);

    if (!nal) {
        return undefined;
    }

    // 2 bytes NAL header, 1 byte VPS id and sub-layer count, then profile_tier_level.
    const ptl: Uint8Array = rbsp(nal).subarray(3);

    if (ptl.length < 12) {
        return undefined;
    }

    const space: string = ['', 'A', 'B', 'C'][ptl[0] >> 6];
    const tier: string = (ptl[0] & 0x20) ? 'H' : 'L';
    const profile: number = ptl[0] & 0x1f;
    // The 32 compatibility flags in reverse bit order.
    const flags: number = (ptl[1] << 24 | ptl[2] << 16 | ptl[3] << 8 | ptl[4]) >>> 0;
    let reversed: number = 0;

    for (let bit: number = 0; bit < 32; bit++) {
        reversed = (reversed * 2) + ((flags >>> bit) & 1);
    }

    const constraints: number[] = [...ptl.subarray(5, 11)];

    while (constraints.length > 0 && constraints.at(-1) === 0) {
        constraints.pop();
    }

    return ['hev1', `${space}${profile}`, reversed.toString(16), `${tier}${ptl[11]}`, ...constraints.map((c: number): string => c.toString(16))].join('.');
};

export interface IAdtsFrame {
    readonly data: Uint8Array;
    readonly sampleRate: number;
    /** `mp4a.40.N`, where N is the audio object type. */
    readonly codec: string;
}

const SAMPLE_RATES: readonly number[] = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350];

/** Splits a PES payload into its ADTS frames, each with its header. */
export const adtsFrames = (
    data: Uint8Array,
): IAdtsFrame[] => {
    const frames: IAdtsFrame[] = [];

    for (let i: number = 0; i + 7 <= data.length;) {
        if (data[i] !== 0xff || (data[i + 1] & 0xf6) !== 0xf0) {
            break;
        }

        const length: number = ((data[i + 3] & 0x03) << 11) | (data[i + 4] << 3) | (data[i + 5] >> 5);

        if (length < 7 || i + length > data.length) {
            break;
        }

        frames.push({
            data: data.subarray(i, i + length),
            sampleRate: SAMPLE_RATES[(data[i + 2] >> 2) & 0x0f] ?? 48_000,
            codec: `mp4a.40.${(data[i + 2] >> 6) + 1}`,
        });
        i += length;
    }

    return frames;
};
