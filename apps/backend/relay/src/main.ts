/**
 * The Media Relay service (ADR-0006). Runs apart from the Mesh, also on another
 * machine. The Mesh signs the tickets with the same FLUX_MEDIA_RELAY_SECRET and
 * gives clients the Relay's public URL (FLUX_MEDIA_RELAY_URL on the Mesh).
 */
import { MediaRelay } from '@flux/relay';

const secret: string | undefined = process.env['FLUX_MEDIA_RELAY_SECRET'];
if (!secret) {
    throw new Error('Missing FLUX_MEDIA_RELAY_SECRET: set the same value on the Mesh and the Relay');
}

export const mediaRelay: MediaRelay = new MediaRelay({
    port: Number(process.env['PORT'] ?? 5_200),
    secret,
});
