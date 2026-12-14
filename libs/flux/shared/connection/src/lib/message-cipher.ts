/**
 * End-to-end encryption of Channel Message payloads with the Agent's
 * `secretKey` (FLUX-30). The Mesh routes on the Channel name and never sees the
 * payload.
 *
 * Wire format: `e:{base64(iv + ciphertext)}`, where the plaintext is the tagged
 * payload (`s:…` or `o:…`). The key is derived once per connection (PBKDF2 is
 * far too slow to run per Message). Each Message gets a random 12-byte IV. The
 * Channel name is authenticated with the payload (AES-GCM additional data),
 * so the Mesh cannot move a Message to another Channel.
 */
const IV_BYTES: number = 12;
const PBKDF2_ITERATIONS: number = 100_000;

export const SEALED_PREFIX: string = 'e:';

// Chunks keep String.fromCharCode below the argument limit for large Messages.
const toBase64 = (
    bytes: Uint8Array,
): string => {
    let binary: string = '';

    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }

    return btoa(binary);
};

const fromBase64 = (
    text: string,
): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (char: string): number => char.charCodeAt(0));

export class MessageCipher {

    private readonly key: Promise<CryptoKey>;

    constructor(
        secretKey: string,
    ) {
        // The salt must be the same on every Agent, so it cannot be random.
        this.key = crypto.subtle
            .importKey('raw', new TextEncoder().encode(secretKey), 'PBKDF2', false, ['deriveKey'])
            .then((material: CryptoKey): Promise<CryptoKey> => crypto.subtle.deriveKey(
                { name: 'PBKDF2', salt: new TextEncoder().encode('flux-messages'), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
                material,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt'],
            ));
    }

    /** `tagged` is the `s:…` or `o:…` payload. Returns `e:…`. */
    public async seal(
        channelName: string,
        tagged: string,
    ): Promise<string> {
        const iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(IV_BYTES));
        const ciphertext: ArrayBuffer = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(channelName) },
            await this.key,
            new TextEncoder().encode(tagged),
        );
        const sealed: Uint8Array = new Uint8Array(IV_BYTES + ciphertext.byteLength);

        sealed.set(iv);
        sealed.set(new Uint8Array(ciphertext), IV_BYTES);

        return `${SEALED_PREFIX}${toBase64(sealed)}`;
    }

    /**
     * Takes `e:…` and returns the tagged payload. Rejects if it was not sealed
     * with the same `secretKey` and Channel, or was changed.
     */
    public async open(
        channelName: string,
        sealed: string,
    ): Promise<string> {
        const bytes: Uint8Array<ArrayBuffer> = fromBase64(sealed.slice(SEALED_PREFIX.length));
        const plaintext: ArrayBuffer = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: new TextEncoder().encode(channelName) },
            await this.key,
            bytes.subarray(IV_BYTES),
        );

        return new TextDecoder().decode(plaintext);
    }
}
