/**
 * Frames on a WebRTC data channel (ADR-0006). An SCTP message holds at most
 * 64 KiB in werift, and a keyframe is larger, so each Frame travels in chunks.
 * The channel is reliable and ordered; the reassembler still drops what it
 * cannot use, as the bytes come from an untrusted peer.
 *
 *  offset  size  field
 *  0       4     Frame sequence number, per channel, unsigned big-endian
 *  4       2     chunk index
 *  6       2     chunk count
 *  8       n     part of the wire Frame
 */
const CHUNK_HEADER_SIZE = 8;
// The smallest max-message-size we meet: werift's 64 KiB.
export const MAX_CHUNK_BYTES = 64 * 1024;
const CHUNK_PAYLOAD_BYTES = MAX_CHUNK_BYTES - CHUNK_HEADER_SIZE;
// 8 MiB, the largest Frame the Relay takes.
const MAX_CHUNKS = 129;
// Incomplete Frames kept at the same time: the oldest goes first.
const MAX_PENDING = 8;

export class FrameChunker {

    private seq: number = 0;

    public chunk(
        bytes: Uint8Array,
    ): Uint8Array<ArrayBuffer>[] {
        const seq: number = this.seq;
        this.seq = (this.seq + 1) >>> 0;

        const count: number = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_PAYLOAD_BYTES));
        const chunks: Uint8Array<ArrayBuffer>[] = [];

        for (let index = 0; index < count; index++) {
            const part: Uint8Array = bytes.subarray(index * CHUNK_PAYLOAD_BYTES, (index + 1) * CHUNK_PAYLOAD_BYTES);
            const chunk: Uint8Array<ArrayBuffer> = new Uint8Array(CHUNK_HEADER_SIZE + part.byteLength);
            const view: DataView = new DataView(chunk.buffer);

            view.setUint32(0, seq);
            view.setUint16(4, index);
            view.setUint16(6, count);
            chunk.set(part, CHUNK_HEADER_SIZE);
            chunks.push(chunk);
        }

        return chunks;
    }
}

interface IPendingFrame {
    readonly parts: (Uint8Array | undefined)[];
    received: number;
}

export class FrameReassembler {

    private readonly pending: Map<number, IPendingFrame> = new Map();

    /**
     * Takes one chunk from an untrusted peer. Returns the wire Frame when its
     * last chunk arrives, or `undefined`. Malformed chunks are dropped.
     */
    public push(
        chunk: Uint8Array,
    ): Uint8Array | undefined {
        if (chunk.byteLength <= CHUNK_HEADER_SIZE) {
            return undefined;
        }

        const view: DataView = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const seq: number = view.getUint32(0);
        const index: number = view.getUint16(4);
        const count: number = view.getUint16(6);
        const part: Uint8Array = chunk.subarray(CHUNK_HEADER_SIZE);

        if ((count === 0) || (count > MAX_CHUNKS) || (index >= count)) {
            return undefined;
        }

        if (count === 1) {
            return part;
        }

        let frame: IPendingFrame | undefined = this.pending.get(seq);

        if (!frame) {
            frame = { parts: new Array<Uint8Array | undefined>(count), received: 0 };
            this.pending.set(seq, frame);

            if (this.pending.size > MAX_PENDING) {
                this.pending.delete(this.pending.keys().next().value as number);
            }
        }

        if ((frame.parts.length !== count) || frame.parts[index]) {
            return undefined;
        }

        frame.parts[index] = part.slice();
        frame.received++;

        if (frame.received < count) {
            return undefined;
        }

        this.pending.delete(seq);

        const parts: Uint8Array[] = frame.parts as Uint8Array[];
        const bytes: Uint8Array = new Uint8Array(parts.reduce((size: number, p: Uint8Array) => size + p.byteLength, 0));
        let offset: number = 0;

        for (const p of parts) {
            bytes.set(p, offset);
            offset += p.byteLength;
        }

        return bytes;
    }
}
