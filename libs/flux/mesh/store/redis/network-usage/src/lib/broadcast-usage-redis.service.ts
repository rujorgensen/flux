/**
 * Broadcast metering in the Mesh's Redis (ADR-0006, FLUX-29). The Media Relay
 * writes, the Mesh and the Portal read.
 *
 *  networks/{networkId}/broadcasts/{name}/stats       JSON IBroadcastStats, the last interval; expires
 *  networks/{networkId}/broadcast-usage/{YYYY-MM}     hash: egressBytes, receiverSeconds, cacheByteSeconds,
 *                                                     and egressBytes:{name} per Broadcast (UTC month)
 */
import type { RedisClient } from 'bun';
import type { IBroadcastStats } from '@flux/shared/media';

// A few missed intervals, then the Portal shows no live stats.
const STATS_TTL_S: number = 15;
// The last month stays readable for a while.
const USAGE_TTL_S: number = 70 * 24 * 3_600;

export interface IBroadcastUsage {
    /** `YYYY-MM`, UTC. */
    readonly month: string;
    readonly egressBytes: number;
    readonly receiverSeconds: number;
    readonly cacheByteSeconds: number;
    /** Egress bytes per Broadcast name. */
    readonly egressBytesByBroadcast: Record<string, number>;
}

const statsKey = (networkId: string, name: string): string => `networks/${networkId}/broadcasts/${name}/stats`;
const usageKey = (networkId: string, month: string): string => `networks/${networkId}/broadcast-usage/${month}`;

export const currentMonth = (): string => new Date().toISOString().slice(0, 7);

export class BroadcastUsageRedisService {

    constructor(
        private readonly _client: RedisClient,
    ) { }

    public async writeStats(
        all: readonly IBroadcastStats[],
    ): Promise<void> {
        const month: string = currentMonth();

        await Promise.all(all.map(async (stats: IBroadcastStats): Promise<void> => {
            const key: string = usageKey(stats.networkId, month);

            await this._client.set(statsKey(stats.networkId, stats.broadcast), JSON.stringify(stats), 'EX', STATS_TTL_S);
            await this._client.hincrby(key, 'egressBytes', stats.egressBytes);
            await this._client.hincrby(key, `egressBytes:${stats.broadcast}`, stats.egressBytes);
            await this._client.hincrby(key, 'receiverSeconds', Math.round(stats.receiverSeconds));
            await this._client.hincrby(key, 'cacheByteSeconds', Math.round(stats.cacheByteSeconds));
            await this._client.expire(key, USAGE_TTL_S);
        }));
    }

    /** The last stats of each Broadcast, or undefined when the Relay has none (no Members, or no Relay). */
    public async readStats(
        networkId: string,
        names: readonly string[],
    ): Promise<(IBroadcastStats | undefined)[]> {
        return Promise.all(names.map(async (name: string): Promise<IBroadcastStats | undefined> => {
            const json: string | null = await this._client.get(statsKey(networkId, name));

            return json ? JSON.parse(json) as IBroadcastStats : undefined;
        }));
    }

    public async readUsage(
        networkId: string,
        month: string,
    ): Promise<IBroadcastUsage> {
        const fields: Record<string, string> = await this._client.hgetall(usageKey(networkId, month));
        const egressBytesByBroadcast: Record<string, number> = {};

        for (const [field, value] of Object.entries(fields)) {
            if (field.startsWith('egressBytes:')) {
                egressBytesByBroadcast[field.slice('egressBytes:'.length)] = Number(value);
            }
        }

        return {
            month,
            egressBytes: Number(fields['egressBytes'] ?? 0),
            receiverSeconds: Number(fields['receiverSeconds'] ?? 0),
            cacheByteSeconds: Number(fields['cacheByteSeconds'] ?? 0),
            egressBytesByBroadcast,
        };
    }
}
