/**
 * Broadcast data in Redis (ADR-0006). Shared by every Mesh Process.
 *
 *  networks/{networkId}/broadcasts                    set of Broadcast names
 *  networks/{networkId}/broadcasts/{name}             hash: createdAt, broadcaster (address)
 *  networks/{networkId}/broadcasts/{name}/receivers   set of Receiver addresses
 *
 * A Broadcast lives until the Authority deletes it, also with no Members.
 */
import type {
    TAddress,
    TBroadcastName,
    TBroadcastState,
    TNetworkId_S,
} from '@flux/shared/types';
import type { RedisConnection } from '../../routing/redis/redis-connection.class';

export type TClaimSeatResult = 'claimed' | 'taken' | 'not-found';

const NOT_FOUND: number = -1;

// KEYS: names set, Broadcast hash. ARGV: name, address.
// The Agent that holds the seat may claim it again (a repeated join).
const CLAIM_SEAT_SCRIPT: string = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 0 then return ${NOT_FOUND} end
local holder = redis.call('HGET', KEYS[2], 'broadcaster')
if (not holder) or (holder == ARGV[2]) then
    redis.call('HSET', KEYS[2], 'broadcaster', ARGV[2])
    return 1
end
return 0`;

// KEYS: Broadcast hash. ARGV: address. Frees the seat only for its holder.
const RELEASE_SEAT_SCRIPT: string = `
if redis.call('HGET', KEYS[1], 'broadcaster') == ARGV[1] then
    redis.call('HDEL', KEYS[1], 'broadcaster')
    return 1
end
return 0`;

// KEYS: names set, Broadcast hash, receivers set. ARGV: name, address.
// Returns 1 if the Broadcast is live, 0 if offline.
const ADD_RECEIVER_SCRIPT: string = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 0 then return ${NOT_FOUND} end
redis.call('SADD', KEYS[3], ARGV[2])
return redis.call('HEXISTS', KEYS[2], 'broadcaster')`;

const namesKey = (networkId: TNetworkId_S): string => `networks/${networkId}/broadcasts`;
const broadcastKey = (networkId: TNetworkId_S, name: TBroadcastName): string => `networks/${networkId}/broadcasts/${name}`;
const receiversKey = (networkId: TNetworkId_S, name: TBroadcastName): string => `${broadcastKey(networkId, name)}/receivers`;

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
    ): Promise<TClaimSeatResult> {
        const result: unknown = await this._redisConnection.hash.eval(
            CLAIM_SEAT_SCRIPT,
            [namesKey(networkId), broadcastKey(networkId, name)],
            [name, address],
        );

        if (result === NOT_FOUND) {
            return 'not-found';
        }

        return result === 1 ? 'claimed' : 'taken';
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

    /** Returns the current state, or `undefined` if the Broadcast does not exist. */
    public async addReceiver(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
    ): Promise<TBroadcastState | undefined> {
        const result: unknown = await this._redisConnection.hash.eval(
            ADD_RECEIVER_SCRIPT,
            [namesKey(networkId), broadcastKey(networkId, name), receiversKey(networkId, name)],
            [name, address],
        );

        if (result === NOT_FOUND) {
            return undefined;
        }

        return result === 1 ? 'live' : 'offline';
    }

    public async removeReceiver(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
    ): Promise<void> {
        await this._redisConnection.hash.srem(receiversKey(networkId, name), address);
    }
}
