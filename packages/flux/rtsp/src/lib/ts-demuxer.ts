/**
 * A minimal MPEG-TS demuxer for what `ffmpeg -c copy -f mpegts` writes:
 * one PAT, one PMT, and one access unit per PES packet.
 */

const PACKET_SIZE: number = 188;
const SYNC_BYTE: number = 0x47;

/** The PMT stream types the bridge passes on. */
export const STREAM_TYPES = {
    h264: 0x1b,
    h265: 0x24,
    aac: 0x0f,
} as const;

type TStreamType = typeof STREAM_TYPES[keyof typeof STREAM_TYPES];

export interface IPesPacket {
    readonly streamType: TStreamType;
    /** In 90 kHz units, unwrapped: it does not jump back at 2^33. */
    readonly pts: number;
    readonly data: Uint8Array;
}

interface IPesBuilder {
    pts: number;
    parts: Uint8Array[];
    size: number;
}

const PTS_WRAP: number = 2 ** 33;

export class TsDemuxer {
    private pending: Uint8Array = new Uint8Array(0);
    private pmtPid: number | undefined;
    private readonly streams: Map<number, TStreamType> = new Map();
    private readonly builders: Map<number, IPesBuilder> = new Map();
    private readonly lastPts: Map<number, number> = new Map();

    constructor(
        private readonly onPes: (pes: IPesPacket) => void,
    ) { }

    public push(
        chunk: Uint8Array,
    ): void {
        const data: Uint8Array = this.pending.length > 0 ? concat([this.pending, chunk]) : chunk;
        let offset: number = 0;

        while (offset + PACKET_SIZE <= data.length) {
            if (data[offset] !== SYNC_BYTE) {
                // Lost sync: find the next sync byte.
                offset++;
                continue;
            }

            this.packet(data.subarray(offset, offset + PACKET_SIZE));
            offset += PACKET_SIZE;
        }

        this.pending = data.slice(offset);
    }

    /** Emits the PES packets that wait for a next start. Call at the end of the stream. */
    public flush(): void {
        for (const pid of this.builders.keys()) {
            this.emit(pid);
        }
    }

    private packet(
        p: Uint8Array,
    ): void {
        const start: boolean = (p[1] & 0x40) !== 0;
        const pid: number = ((p[1] & 0x1f) << 8) | p[2];
        const adaptation: number = (p[3] >> 4) & 0x3;
        // Skip the adaptation field.
        const offset: number = (adaptation & 0x2) ? 5 + p[4] : 4;

        if (!(adaptation & 0x1) || offset >= PACKET_SIZE) {
            return;
        }

        const payload: Uint8Array = p.subarray(offset);

        if (pid === 0) {
            if (start) {
                this.pat(payload.subarray(1 + payload[0]));
            }
        } else if (pid === this.pmtPid) {
            if (start) {
                this.pmt(payload.subarray(1 + payload[0]));
            }
        } else if (this.streams.has(pid)) {
            this.pes(pid, start, payload);
        }
    }

    private pat(
        section: Uint8Array,
    ): void {
        // The first program that is not the network PID.
        const end: number = 3 + (((section[1] & 0x0f) << 8) | section[2]) - 4;

        for (let i: number = 8; i + 4 <= end; i += 4) {
            if (((section[i] << 8) | section[i + 1]) !== 0) {
                this.pmtPid = ((section[i + 2] & 0x1f) << 8) | section[i + 3];

                return;
            }
        }
    }

    private pmt(
        section: Uint8Array,
    ): void {
        const end: number = 3 + (((section[1] & 0x0f) << 8) | section[2]) - 4;
        const programInfoLength: number = ((section[10] & 0x0f) << 8) | section[11];

        for (let i: number = 12 + programInfoLength; i + 5 <= end;) {
            const type: number = section[i];
            const pid: number = ((section[i + 1] & 0x1f) << 8) | section[i + 2];

            if ((Object.values(STREAM_TYPES) as number[]).includes(type)) {
                this.streams.set(pid, type as TStreamType);
            }

            i += 5 + (((section[i + 3] & 0x0f) << 8) | section[i + 4]);
        }
    }

    private pes(
        pid: number,
        start: boolean,
        payload: Uint8Array,
    ): void {
        if (start) {
            this.emit(pid);

            // Packet start code prefix 00 00 01, then the PES header.
            if (payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) {
                return;
            }

            const hasPts: boolean = (payload[7] & 0x80) !== 0;
            const headerLength: number = payload[8];

            if (!hasPts) {
                return;
            }

            this.builders.set(pid, {
                pts: this.unwrap(pid, readPts(payload.subarray(9))),
                parts: [payload.slice(9 + headerLength)],
                size: payload.length - 9 - headerLength,
            });

            return;
        }

        const builder: IPesBuilder | undefined = this.builders.get(pid);

        if (builder) {
            builder.parts.push(payload.slice());
            builder.size += payload.length;
        }
    }

    // A PES ends only when the next one starts, so each Frame waits one frame interval.
    private emit(
        pid: number,
    ): void {
        const builder: IPesBuilder | undefined = this.builders.get(pid);

        if (!builder) {
            return;
        }

        this.builders.delete(pid);
        this.onPes({
            streamType: this.streams.get(pid)!,
            pts: builder.pts,
            data: concat(builder.parts),
        });
    }

    private unwrap(
        pid: number,
        pts: number,
    ): number {
        const last: number | undefined = this.lastPts.get(pid);
        let value: number = pts;

        if (last !== undefined) {
            // Keep the value within half a wrap of the last one.
            const base: number = last - (last % PTS_WRAP);

            value = base + pts;
            if (value - last < -PTS_WRAP / 2) {
                value += PTS_WRAP;
            } else if (value - last > PTS_WRAP / 2) {
                value -= PTS_WRAP;
            }
        }

        this.lastPts.set(pid, value);

        return value;
    }
}

const readPts = (
    b: Uint8Array,
): number => ((b[0] >> 1) & 0x07) * 2 ** 30
    + ((b[1] << 7) | (b[2] >> 1)) * 2 ** 15
    + ((b[3] << 7) | (b[4] >> 1));

const concat = (
    parts: readonly Uint8Array[],
): Uint8Array => {
    if (parts.length === 1) {
        return parts[0];
    }

    const out: Uint8Array = new Uint8Array(parts.reduce((n: number, p: Uint8Array): number => n + p.length, 0));
    let offset: number = 0;

    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }

    return out;
};
