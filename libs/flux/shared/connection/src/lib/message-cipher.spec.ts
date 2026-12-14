import { describe, expect, it } from 'bun:test';
import { MessageCipher } from './message-cipher';

const fails = (promise: Promise<unknown>): Promise<boolean> => promise.then(() => false, () => true);

describe('MessageCipher', () => {
    it('seals a tagged payload so it reads only with the same secretKey and Channel', async () => {
        const cipher: MessageCipher = new MessageCipher('farm-secret');
        const sealed: string = await cipher.seal('temperature', 'o:{"celsius":21}');

        expect(sealed.startsWith('e:')).toBe(true);
        expect(sealed).not.toContain('celsius');
        expect(await new MessageCipher('farm-secret').open('temperature', sealed)).toBe('o:{"celsius":21}');
        expect(await fails(new MessageCipher('other-secret').open('temperature', sealed))).toBe(true);
        // The Mesh cannot move a Message to another Channel.
        expect(await fails(cipher.open('humidity', sealed))).toBe(true);
    });

    it('uses a new IV for each Message, and handles large ones', async () => {
        const cipher: MessageCipher = new MessageCipher('farm-secret');
        const large: string = `s:${'x'.repeat(200_000)}`;

        expect(await cipher.seal('c', 's:a')).not.toBe(await cipher.seal('c', 's:a'));
        expect(await cipher.open('c', await cipher.seal('c', large))).toBe(large);
    });
});
