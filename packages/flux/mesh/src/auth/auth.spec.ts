import { afterEach, describe, expect, it } from 'bun:test';
import * as jwt from 'jsonwebtoken';
import type { TNetworkId_S } from '@flux/shared/types';
import { generateToken, verifyTokenOrThrow } from './auth';

const PUBLIC_FALLBACK: string = 'your-very-secure-secret';
const payload = { networkId: 'network-a' as TNetworkId_S, isAuthority: true };

describe('Mesh ticket secret', () => {
    afterEach(() => {
        delete process.env['FLUX_MESH_JWT_SECRET'];
    });

    it('refuses a ticket signed with the public fallback when a secret is set', () => {
        process.env['FLUX_MESH_JWT_SECRET'] = 'a-long-random-test-secret';
        const forged: string = jwt.sign(payload, PUBLIC_FALLBACK);

        expect(() => verifyTokenOrThrow(forged)).toThrow('Invalid or expired token');
    });

    it('accepts its own ticket when a secret is set', () => {
        process.env['FLUX_MESH_JWT_SECRET'] = 'a-long-random-test-secret';

        expect(verifyTokenOrThrow(generateToken(payload)).networkId).toBe(payload.networkId);
    });

    it('keeps working on the fallback when no secret is set, so a deploy without it does not break clients', () => {
        expect(verifyTokenOrThrow(jwt.sign(payload, PUBLIC_FALLBACK)).isAuthority).toBe(true);
    });
});
