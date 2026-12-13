import { describe, expect, it } from 'bun:test';
import { isBroadcastName, isBroadcastRole } from './broadcast.type';

describe('isBroadcastName', () => {
    it('accepts letters, numbers and dashes', () => {
        expect(isBroadcastName('farm-cam-1')).toBe(true);
    });

    it('rejects names that would break the wire format or Redis keys', () => {
        for (const name of ['', 'a:b', 'a/b', 'a b', 'å', 'x'.repeat(101)]) {
            expect(isBroadcastName(name)).toBe(false);
        }
    });
});

describe('isBroadcastRole', () => {
    it('accepts only the two roles', () => {
        expect(isBroadcastRole('broadcaster')).toBe(true);
        expect(isBroadcastRole('receiver')).toBe(true);
        expect(isBroadcastRole(true)).toBe(false);
        expect(isBroadcastRole('publisher')).toBe(false);
    });
});
