/**
 * The secret that signs Relay tickets (ADR-0006). A self-hoster sets nothing:
 * the first Mesh Process or Relay that starts puts a random secret in the
 * Mesh's Redis, and all others read it. FLUX_MEDIA_RELAY_SECRET overrides it,
 * for a Relay without access to that Redis.
 */
import { RedisClient } from 'bun';

const SECRET_KEY: string = 'flux:media-relay:secret';

export const resolveRelaySecret = async (
    override: string | undefined,
    redisUrl: string,
): Promise<string> => {
    if (override) {
        return override;
    }

    const client: RedisClient = new RedisClient(redisUrl);

    try {
        // NX: a second writer keeps the first value, so all agree.
        await client.send('SET', [SECRET_KEY, Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64'), 'NX']);
        const secret: string | null = await client.get(SECRET_KEY);

        if (!secret) {
            throw new Error(`No Relay secret in Redis at '${SECRET_KEY}'`);
        }

        return secret;
    } finally {
        client.close();
    }
};
