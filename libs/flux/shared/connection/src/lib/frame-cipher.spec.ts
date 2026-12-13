import { describe, expect, it } from 'bun:test';
import { FrameCipher } from './frame-cipher';

const rejectionOf = (
    promise: Promise<unknown>,
): Promise<string> => promise.then((): string => 'resolved', (): string => 'rejected');

describe('FrameCipher', () => {
    const payload: Uint8Array = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const HEADER = { track: 'main', keyframe: false, timestamp: 1_000 } as const;

    it('decrypts what an Agent with the same secretKey and Broadcast encrypted', async () => {
        const sealed: Uint8Array = await new FrameCipher('secret', 'cam').encrypt(HEADER, payload);

        expect(await new FrameCipher('secret', 'cam').decrypt(HEADER, sealed)).toEqual(payload);
    });

    it('hides the payload, with a new IV for each Frame', async () => {
        const cipher: FrameCipher = new FrameCipher('secret', 'cam');
        const first: Uint8Array = await cipher.encrypt(HEADER, payload);
        const second: Uint8Array = await cipher.encrypt(HEADER, payload);

        // IV (12) + ciphertext + GCM tag (16).
        expect(first.length).toBe(12 + payload.length + 16);
        expect(first).not.toEqual(second);
        expect(Buffer.from(first).includes(Buffer.from(payload))).toBe(false);
    });

    it('refuses another secretKey, another Broadcast, and a changed payload', async () => {
        const sealed: Uint8Array = await new FrameCipher('secret', 'cam').encrypt(HEADER, payload);
        const changed: Uint8Array = sealed.slice();
        changed[20] ^= 1;

        expect(await rejectionOf(new FrameCipher('other', 'cam').decrypt(HEADER, sealed))).toBe('rejected');
        expect(await rejectionOf(new FrameCipher('secret', 'other-cam').decrypt(HEADER, sealed))).toBe('rejected');
        expect(await rejectionOf(new FrameCipher('secret', 'cam').decrypt(HEADER, changed))).toBe('rejected');
    });

    it('refuses a payload under another header: the Relay cannot move or replay it', async () => {
        const sealed: Uint8Array = await new FrameCipher('secret', 'cam').encrypt(HEADER, payload);
        const cipher: FrameCipher = new FrameCipher('secret', 'cam');

        expect(await rejectionOf(cipher.decrypt({ ...HEADER, track: 'sub' }, sealed))).toBe('rejected');
        expect(await rejectionOf(cipher.decrypt({ ...HEADER, keyframe: true }, sealed))).toBe('rejected');
        expect(await rejectionOf(cipher.decrypt({ ...HEADER, timestamp: 2_000 }, sealed))).toBe('rejected');
    });
});
