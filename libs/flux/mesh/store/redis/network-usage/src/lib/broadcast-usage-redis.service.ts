/**
 * Broadcast metering in the Mesh's Redis (ADR-0006, FLUX-29). The Media Relay
 * writes, the Mesh and the Portal read.
 *
 *  networks/{networkId}/broadcasts/{name}/stats       JSON IBroadcastStats, the last interval; expires
 *  networks/{networkId}/broadcast-usage/{YYYY-MM}     hash: egressBytes, receiverSeconds, cacheByteSeconds,
 *                                                     and egressBytes:{name} per Broadcast (UTC month)
 *  networks/{networkId}/broadcast-limits              hash IBroadcastLimits, written by the Portal from the
 *                                                     network's subscription; a missing field is no limit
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

/** Per network, from its subscription (ADR-0006). */
export interface IBroadcastLimits {
    /** Live Broadcasts at once: a new one is refused. */
    readonly liveBroadcasts?: number;
    /** Receivers per Broadcast: a new one is refused. */
    readonly receiversPerBroadcast?: number;
    /** Main Track bitrate: above it the Relay drops the main Track; Receivers get sub and audio. */
    readonly ingestKbps?: number;
    /** Relay egress per UTC month: at it, Broadcasts are cut and none can start until the next month. */
    readonly transferBytesPerMonth?: number;
}

const LIMIT_FIELDS: readonly (keyof IBroadcastLimits)[] = ['liveBroadcasts', 'receiversPerBroadcast', 'ingestKbps', 'transferBytesPerMonth'];

export const broadcastLimitsKey = (networkId: string): string => `networks/${networkId}/broadcast-limits`;

/** Reads the limits from the hash fields (strings); a missing or bad field is no limit. */
export const parseBroadcastLimits = (
    values: readonly (string | null | undefined)[],
): IBroadcastLimits => Object.fromEntries(LIMIT_FIELDS.flatMap((field: keyof IBroadcastLimits, i: number): [string, number][] => {
    const value: number = Number(values[i] ?? Number.NaN);

    return Number.isFinite(value) ? [[field, value]] : [];
}));

export const broadcastLimitFields = LIMIT_FIELDS;

const statsKey = (networkId: string, name: string): string => `networks/${networkId}/broadcasts/${name}/stats`;
export const usageKey = (networkId: string, month: string): string => `networks/${networkId}/broadcast-usage/${month}`;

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

    /** Replaces the limits of the network. */
    public async writeLimits(
        networkId: string,
        limits: IBroadcastLimits,
    ): Promise<void> {
        const key: string = broadcastLimitsKey(networkId);

        await this._client.del(key);

        const fields: Record<string, string> = Object.fromEntries(
            Object.entries(limits).flatMap(([field, value]: [string, number | undefined]): [string, string][] => value === undefined ? [] : [[field, String(value)]]),
        );

        if (Object.keys(fields).length > 0) {
            await this._client.hset(key, fields);
        }
    }

    public async readLimits(
        networkId: string,
    ): Promise<IBroadcastLimits> {
        return parseBroadcastLimits(await this._client.hmget(broadcastLimitsKey(networkId), [...LIMIT_FIELDS]));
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
