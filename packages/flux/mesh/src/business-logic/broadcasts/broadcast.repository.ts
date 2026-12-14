/**
 * Broadcast data in Redis (ADR-0006). Shared by every Mesh Process.
 *
 *  networks/{networkId}/broadcasts                    set of Broadcast names
 *  networks/{networkId}/broadcasts/{name}             hash: createdAt, broadcaster (address)
 *  networks/{networkId}/broadcasts/{name}/receivers   set of Receiver addresses
 *  ~/machines/processes/{process}/broadcast-members    set of {networkId}|{name}|{address}|{role}
 *
 * A Broadcast lives until the Authority deletes it, also with no Members. The
 * per-Process set lets a live Process free the seats and receive rights of a
 * Process that crashed.
 */
import type {
    TAddress,
    TBroadcastName,
    TBroadcastRole,
    TBroadcastState,
    TNetworkId_S,
    TProcessAddress,
} from '@flux/shared/types';
import type { RedisConnection } from '../../routing/redis/redis-connection.class';
import {
    type IBroadcastLimits,
    broadcastLimitFields,
    broadcastLimitsKey,
    currentMonth,
    parseBroadcastLimits,
    usageKey,
} from '@flux/mesh/store/redis/network-usage';

/** The seat was free, or the address of the Agent that held it. */
export type TClaimSeatResult = { previousHolder: TAddress | undefined; } | 'not-found' | 'seat-taken';

export interface IProcessMember {
    networkId: TNetworkId_S;
    name: TBroadcastName;
    address: TAddress;
    role: TBroadcastRole;
}

const NOT_FOUND: number = -1;
const SEAT_TAKEN: number = -2;
const LIMIT_REACHED: number = -3;

// KEYS: names set, Broadcast hash. ARGV: name, address, '1' to keep a seat
// only (no takeover).
// The Authority's latest grant wins: a Broadcaster that reconnects on a new
// socket takes the seat back from its old, maybe half-open, socket. A socket
// that lost the seat must not take it back with a later join on the same socket.
// Returns the previous holder, or '' if the seat was free.
const CLAIM_SEAT_SCRIPT: string = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 0 then return ${NOT_FOUND} end
local holder = redis.call('HGET', KEYS[2], 'broadcaster')
if ARGV[3] == '1' and holder and holder ~= ARGV[2] then return ${SEAT_TAKEN} end
redis.call('HSET', KEYS[2], 'broadcaster', ARGV[2])
if not holder then return '' end
return holder`;

// KEYS: Broadcast hash. ARGV: address. Frees the seat only for its holder.
const RELEASE_SEAT_SCRIPT: string = `
if redis.call('HGET', KEYS[1], 'broadcaster') == ARGV[1] then
    redis.call('HDEL', KEYS[1], 'broadcaster')
    return 1
end
return 0`;

// KEYS: names set, Broadcast hash, receivers set. ARGV: name, address, the
// most Receivers ('' for no limit). A Receiver that is already in counts.
// Returns 1 if the Broadcast is live, 0 if offline.
const ADD_RECEIVER_SCRIPT: string = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 0 then return ${NOT_FOUND} end
if ARGV[3] ~= '' and redis.call('SISMEMBER', KEYS[3], ARGV[2]) == 0 and redis.call('SCARD', KEYS[3]) >= tonumber(ARGV[3]) then return ${LIMIT_REACHED} end
redis.call('SADD', KEYS[3], ARGV[2])
return redis.call('HEXISTS', KEYS[2], 'broadcaster')`;

const namesKey = (networkId: TNetworkId_S): string => `networks/${networkId}/broadcasts`;
const broadcastKey = (networkId: TNetworkId_S, name: TBroadcastName): string => `networks/${networkId}/broadcasts/${name}`;
const receiversKey = (networkId: TNetworkId_S, name: TBroadcastName): string => `${broadcastKey(networkId, name)}/receivers`;
const processMembersKey = (processAddress: TProcessAddress): string => `~/machines/processes/${processAddress}/broadcast-members`;
const processOf = (address: TAddress): TProcessAddress => address.slice(0, address.lastIndexOf('/')) as TProcessAddress;
const processMember = (member: IProcessMember): string => `${member.networkId}|${member.name}|${member.address}|${member.role}`;

export interface IBroadcastSummary {
    readonly name: TBroadcastName;
    readonly createdAt: string | undefined;
    /** The address of the Broadcaster, or undefined while offline. */
    readonly broadcaster: TAddress | undefined;
    readonly receivers: number;
}

export class BroadcastRepository {

    constructor(
        private readonly _redisConnection: RedisConnection,
    ) { }

    /** Does nothing if the Broadcast already exists. */
    public async create(
        networkId: TNetworkId_S,
        name: TBroadcastName,
    ): Promise<void> {
        if (await this._redisConnection.hash.sadd(namesKey(networkId), name) === 1) {
            await this._redisConnection.hash.hset(broadcastKey(networkId, name), { createdAt: new Date().toISOString() });
        }
    }

    /** Returns false if the Broadcast did not exist. */
    public async delete(
        networkId: TNetworkId_S,
        name: TBroadcastName,
    ): Promise<boolean> {
        const removed: number = await this._redisConnection.hash.srem(namesKey(networkId), name);

        await this._redisConnection.hash.del(broadcastKey(networkId, name), receiversKey(networkId, name));

        return removed === 1;
    }

    public async claimSeat(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
        keepOnly: boolean,
    ): Promise<TClaimSeatResult> {
        const result: unknown = await this._redisConnection.hash.eval(
            CLAIM_SEAT_SCRIPT,
            [namesKey(networkId), broadcastKey(networkId, name)],
            [name, address, keepOnly ? '1' : '0'],
        );

        if (result === NOT_FOUND) {
            return 'not-found';
        }

        if (result === SEAT_TAKEN) {
            return 'seat-taken';
        }

        return { previousHolder: (typeof result === 'string') && (result !== '') ? result as TAddress : undefined };
    }

    /** Returns true if `address` held the seat, so the Broadcast is now offline. */
    public async releaseSeat(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
    ): Promise<boolean> {
        const result: unknown = await this._redisConnection.hash.eval(
            RELEASE_SEAT_SCRIPT,
            [broadcastKey(networkId, name)],
            [address],
        );

        return result === 1;
    }

    /** Returns the current state, `undefined` if the Broadcast does not exist, or 'limit' at `maxReceivers`. */
    public async addReceiver(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
        maxReceivers: number | undefined,
    ): Promise<TBroadcastState | 'limit' | undefined> {
        const result: unknown = await this._redisConnection.hash.eval(
            ADD_RECEIVER_SCRIPT,
            [namesKey(networkId), broadcastKey(networkId, name), receiversKey(networkId, name)],
            [name, address, maxReceivers === undefined ? '' : String(maxReceivers)],
        );

        if (result === NOT_FOUND) {
            return undefined;
        }

        if (result === LIMIT_REACHED) {
            return 'limit';
        }

        return result === 1 ? 'live' : 'offline';
    }

    /** Records a Member on its Process, before the seat or the receive rights are written. */
    public async trackMember(
        member: IProcessMember,
    ): Promise<void> {
        await this._redisConnection.hash.sadd(processMembersKey(processOf(member.address)), processMember(member));
    }

    public async untrackMember(
        member: IProcessMember,
    ): Promise<void> {
        await this._redisConnection.hash.srem(processMembersKey(processOf(member.address)), processMember(member));
    }

    /** The Members a Process holds. Each entry goes with `untrackMember`. */
    public async readProcessMembers(
        processAddress: TProcessAddress,
    ): Promise<IProcessMember[]> {
        const entries: string[] = await this._redisConnection.hash.smembers(processMembersKey(processAddress));

        return entries.flatMap((entry: string): IProcessMember[] => {
            const [networkId, name, address, role] = entry.split('|');

            return (networkId && name && address && ((role === 'broadcaster') || (role === 'receiver')))
                ? [{ networkId: networkId as TNetworkId_S, name: name as TBroadcastName, address: address as TAddress, role }]
                : [];
        });
    }

    /** The network's limits, from its subscription (FLUX-29). */
    public async readLimits(
        networkId: TNetworkId_S,
    ): Promise<IBroadcastLimits> {
        return parseBroadcastLimits(await this._redisConnection.hash.hmget(broadcastLimitsKey(networkId), [...broadcastLimitFields]));
    }

    /** The Relay egress of the network this UTC month. */
    public async readEgressBytes(
        networkId: TNetworkId_S,
    ): Promise<number> {
        const [bytes] = await this._redisConnection.hash.hmget(usageKey(networkId, currentMonth()), ['egressBytes']);

        return Number(bytes ?? 0);
    }

    /** The live Broadcasts of the network other than `name`. */
    public async countLiveExcept(
        networkId: TNetworkId_S,
        name: TBroadcastName,
    ): Promise<number> {
        const names: string[] = (await this._redisConnection.hash.smembers(namesKey(networkId))).filter((other: string): boolean => other !== name);
        const holders: (string | null)[] = await Promise.all(names.map(async (other: string): Promise<string | null> => (await this._redisConnection.hash.hmget(broadcastKey(networkId, other as TBroadcastName), ['broadcaster']))[0] ?? null));

        return holders.filter((holder: string | null): boolean => holder !== null).length;
    }

    /** Every Broadcast of the Network, sorted by name. */
    public async readAll(
        networkId: TNetworkId_S,
    ): Promise<IBroadcastSummary[]> {
        const names: string[] = (await this._redisConnection.hash.smembers(namesKey(networkId))).sort();

        return Promise.all(names.map(async (name: string): Promise<IBroadcastSummary> => {
            const [createdAt, broadcaster] = await this._redisConnection.hash.hmget(broadcastKey(networkId, name as TBroadcastName), ['createdAt', 'broadcaster']);

            return {
                name: name as TBroadcastName,
                createdAt: createdAt ?? undefined,
                broadcaster: (broadcaster ?? undefined) as TAddress | undefined,
                receivers: await this._redisConnection.hash.scard(receiversKey(networkId, name as TBroadcastName)),
            };
        }));
    }

    public async removeReceiver(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
    ): Promise<void> {
        await this._redisConnection.hash.srem(receiversKey(networkId, name), address);
    }
}
