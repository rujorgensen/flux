/**
 * End-to-end encryption of Frame payloads with the Agent's `secretKey`
 * (ADR-0006). The header stays in clear text for the Media Relay; only the
 * payload is encrypted, so the Relay and the Mesh never see the picture.
 *
 * The key is derived once per Broadcast (PBKDF2 is far too slow to run per
 * Frame). Each payload gets a random 12-byte IV, sent in front of the
 * ciphertext: 12 + 16 (GCM tag) = 28 extra bytes per Frame. With random IVs
 * one key is safe for about 2^32 Frames: more than two years at 60 per second.
 *
 * The header is authenticated with the payload (AES-GCM additional data), so
 * the Relay cannot move a payload to another Track, flip its keyframe flag or
 * send it again with another timestamp.
 */
import type { IFrameHeader } from '@flux/shared/media';

const IV_BYTES: number = 12;
const PBKDF2_ITERATIONS: number = 100_000;

type TSealedHeader = Pick<IFrameHeader, 'track' | 'keyframe' | 'timestamp'>;

const additionalData = (
    header: TSealedHeader,
): Uint8Array<ArrayBuffer> => new TextEncoder().encode(`${header.track}:${header.keyframe ? 1 : 0}:${header.timestamp}`);

export class FrameCipher {

    private readonly key: Promise<CryptoKey>;

    constructor(
        secretKey: string,
        broadcastName: string,
    ) {
        // The salt must be the same on every Agent, so it cannot be random. Per
        // Broadcast, so two Broadcasts never share a key.
        this.key = crypto.subtle
            .importKey('raw', new TextEncoder().encode(secretKey), 'PBKDF2', false, ['deriveKey'])
            .then((material: CryptoKey): Promise<CryptoKey> => crypto.subtle.deriveKey(
                { name: 'PBKDF2', salt: new TextEncoder().encode(`flux-broadcast:${broadcastName}`), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
                material,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt'],
            ));
    }

    public async encrypt(
        header: TSealedHeader,
        payload: Uint8Array,
    ): Promise<Uint8Array> {
        const iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(IV_BYTES));
        const ciphertext: ArrayBuffer = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: additionalData(header) }, await this.key, payload as Uint8Array<ArrayBuffer>);
        const sealed: Uint8Array = new Uint8Array(IV_BYTES + ciphertext.byteLength);

        sealed.set(iv);
        sealed.set(new Uint8Array(ciphertext), IV_BYTES);

        return sealed;
    }

    /** Rejects if the payload was not sealed with the same `secretKey`, Broadcast and header, or was changed. */
    public async decrypt(
        header: TSealedHeader,
        sealed: Uint8Array,
    ): Promise<Uint8Array> {
        const plaintext: ArrayBuffer = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: sealed.subarray(0, IV_BYTES) as Uint8Array<ArrayBuffer>, additionalData: additionalData(header) },
            await this.key,
            sealed.subarray(IV_BYTES) as Uint8Array<ArrayBuffer>,
        );

        return new Uint8Array(plaintext);
    }
}
