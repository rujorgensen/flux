/**
 * Length-prefixed frames for the machine path: a 4-byte big-endian length, then UTF-8.
 */
export const encodeFrame = (
    frame: string,
): Buffer => {
    const payload: Buffer = Buffer.from(frame, 'utf8');
    const bytes: Buffer = Buffer.allocUnsafe(4 + payload.length);

    bytes.writeUInt32BE(payload.length, 0);
    payload.copy(bytes, 4);

    return bytes;
};

export class FrameDecoder {
    private buffer: Buffer = Buffer.alloc(0);

    /**
     * Adds received bytes and returns every frame that is now complete.
     */
    public push(
        data: Buffer,
    ): string[] {
        this.buffer = this.buffer.length === 0 ? Buffer.from(data) : Buffer.concat([this.buffer, data]);

        const frames: string[] = [];
        let offset: number = 0;

        while ((this.buffer.length - offset) >= 4) {
            const length: number = this.buffer.readUInt32BE(offset);

            if ((this.buffer.length - offset - 4) < length) {
                break;
            }

            frames.push(this.buffer.toString('utf8', offset + 4, offset + 4 + length));
            offset += 4 + length;
        }

        this.buffer = this.buffer.subarray(offset);

        return frames;
    }
}

// ****************************************************************************
// *** Frame kinds
// ****************************************************************************
// Channel frame: C\n{topic}\n{senderClientId}\n{sequence}\n{message}
// Direct frame:  D\n{address}\n{message}

export interface IChannelFrame {
    topic: string;
    senderClientId: string;
    sequence: number;
    message: string;
}

export const encodeChannelFrame = (
    frame: IChannelFrame,
): string => `C\n${frame.topic}\n${frame.senderClientId}\n${frame.sequence}\n${frame.message}`;

export const encodeDirectFrame = (
    address: string,
    message: string,
): string => `D\n${address}\n${message}`;

/**
 * Splits a frame into its kind and fields. The last field (the message) keeps any newlines.
 */
export const decodeFrame = (
    frame: string,
): { kind: 'C'; channel: IChannelFrame; } | { kind: 'D'; address: string; message: string; } | undefined => {
    if (frame.startsWith('C\n')) {
        const fields: string[] = splitFields(frame, 4);

        if (fields.length !== 5) {
            return undefined;
        }

        return {
            kind: 'C',
            channel: {
                topic: fields[1],
                senderClientId: fields[2],
                sequence: Number(fields[3]),
                message: fields[4],
            },
        };
    }

    if (frame.startsWith('D\n')) {
        const fields: string[] = splitFields(frame, 2);

        return fields.length === 3
            ? { kind: 'D', address: fields[1], message: fields[2] }
            : undefined;
    }

    return undefined;
};

const splitFields = (
    frame: string,
    separators: number,
): string[] => {
    const fields: string[] = [];
    let start: number = 0;

    for (let i = 0; i < separators; i++) {
        const index: number = frame.indexOf('\n', start);

        if (index === -1) {
            return fields;
        }

        fields.push(frame.slice(start, index));
        start = index + 1;
    }

    fields.push(frame.slice(start));

    return fields;
};
