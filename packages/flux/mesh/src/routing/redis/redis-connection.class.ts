import {
    BunRedisClient,
    BunRedisPubSub,
} from '@core/redis/bun';
import type {
    TAddress,
    TChannelName,
    TClientId,
    TNetworkId_S,
    TNetworkToken_S,
    TProcessAddress,
} from '@flux/shared/types';
// import { NetworkAuthorityRedisService } from '@flux/mesh/store/redis/network-authority';
// import { NetworkAgentRedisService } from '@flux/mesh/store/redis/network-agent';
import type { TGlobalChannel } from '../global-channel/global-channel-pubsub.class';
import type { TProcessInbox } from '../addressing.utils';
import {
    channelMembershipKey,
    channelTopic,
    channelTrafficKey,
} from '../channel-delivery/channel-keys.utils';
import {
    type ISplitMessageResult,
    type TMessageConstruct,
    splitOrThrowMessage,
} from './_utils/split-message.utils';

let redisConnection: RedisConnection | undefined;

if (!process.env['FLUX_MESH_REDIS_URL']) {
    throw new Error('Missing FLUX_MESH_REDIS_URL in .env');
}

/**
 * Singleton function to get the Redis connection.
 * 
 * @param { string } [connectionString] - Optional connection string override
 * 
 * @returns { RedisConnection } The singleton Redis connection
 */
export const getMeshRedisConnection = (
    _connectionString?: string,
) => {
    // We have to read the env variable here, because otherwise it can't be modified in tests
    redisConnection ??= new RedisConnection(process.env['FLUX_MESH_REDIS_URL'] as string);

    return redisConnection;
};

export type MessageCallback = (message: string, channel?: string) => unknown;

interface INetworkChannelListener {
    topic: string;
    listenerAddress: string;
    onTraffic: MessageCallback;
    onMembership: MessageCallback;
}

export class RedisConnection {
    // Dedicated client for handling hash
    private readonly cacheClient: BunRedisClient;

    // Dedicated clients for handling pub/sub
    private readonly pubSub: BunRedisPubSub;

    // Portal packet views, keyed by the caller's callback so that unsubscribe finds the wrappers.
    private readonly networkChannelListeners: Map<unknown, INetworkChannelListener> = new Map();

    // Wrapper to not expose BunRedisClient functions
    public readonly hash;
    public readonly sortedSet;

    constructor(
        optionsOrURL: string | {
            name?: string, // Optional name for the client to tell them apart in the logs
            url: string,
        },
    ) {
        const url = typeof optionsOrURL === 'string'
            ? optionsOrURL
            : optionsOrURL.url;

        this.cacheClient = new BunRedisClient({
            url,
            socket: {
                reconnectStrategy: (
                    retries: number,
                ) => {
                    // if (retries > 10) {
                    //     console.error('❌ Redis reconnect failed after 10 attempts.');
                    //     return new Error('Redis reconnect limit reached');
                    // }

                    console.warn(`🔄 Redis reconnection attempt #${retries}`);

                    // Backoff in ms
                    return Math.min(retries * 100, 3_000);
                },
            },
        });

        void this.cacheClient
            .connect()
            .catch(() => {
                console.log('caught');
            });

        this.cacheClient
            .on('error', (error) => {
                console.error('❌ Redis client error:', error.message);

                // Socket closed unexpectedly
                // Failed to connect
            })
            .on('reconnecting', () => {
                console.log('🔄 Redis reconnecting...');
            })
            .on('ready', () => {
                console.log('✅ Redis client ready');
            })
            .on('end', () => {
                console.warn('🚫 Redis connection closed');
            });

        // this.networkAuthoritySet = new NetworkAuthorityRedisService(this.cacheClient.client);
        // this.networkAgentRedisService = new NetworkAgentRedisService(this.cacheClient.client);

        // *** Create Redis subscriber
        this.pubSub = new BunRedisPubSub(
            {
                name: (typeof optionsOrURL === 'object') ? optionsOrURL.name : undefined,
                url,
                socket: {
                    reconnectStrategy: (
                        retries: number,
                    ) => {
                        console.warn(`🔄 Redis reconnection attempt #${retries}`);

                        // Backoff in ms
                        return Math.min(retries * 100, 3_000);
                    },
                },
            });

        this.pubSub
            .connect()
            .catch(() => console.error('pubsub connection failed'));

        // Dedicated client
        const hashClient = this.cacheClient.client;

        this.sortedSet = {
            zadd: hashClient.zadd.bind(hashClient),
            zrem: hashClient.zrem.bind(hashClient),
            zscore: hashClient.zscore.bind(hashClient),
            zrangebylex: hashClient.zrangebylex.bind(hashClient),
            zrangebyscore: hashClient.zrangebyscore.bind(hashClient),
        };

        this.hash = {
            sadd: hashClient.sadd.bind(hashClient),
            hset: hashClient.hset.bind(hashClient),
            hget: hashClient.hget.bind(hashClient),
            hdel: hashClient.hdel.bind(hashClient),
            smembers: hashClient.smembers.bind(hashClient),
            srem: hashClient.srem.bind(hashClient),
            scard: hashClient.scard.bind(hashClient),
            del: hashClient.del.bind(hashClient),
            hincrby: hashClient.hincrby.bind(hashClient),
            hmget: hashClient.hmget.bind(hashClient),
            expire: hashClient.expire.bind(hashClient),
            // Runs a Lua script atomically, for check-and-set across Mesh Processes.
            eval: (
                script: string,
                keys: string[],
                args: string[],
            ): Promise<unknown> => hashClient.send('EVAL', [script, String(keys.length), ...keys, ...args]),
        };
    }

    // ****************************************************************************
    // *** Publish To All Channels
    // ****************************************************************************

    /**
     * Publishes a websocket channel event to all processes, except the one specified.
     */
    public async publishWebsocketChannelEvent(
        skipProcessAddress: TProcessAddress,
        channel: TGlobalChannel,
        message: string,
    ): Promise<void> {
        try {
            await this.pubSub.publish(`~${channel}`, `${skipProcessAddress}:${message}`);
        } catch {
            console.error(`Publish failed on global channel event: '${channel}'`);
        }
    }

    /**
     * Subscribes to one websocket channel event from all processes.
     */
    /** Resolves with a function that ends this subscription. */
    public async subscribeWebsocketChannelEvent(
        channel: TGlobalChannel,
        callback: (
            skipProcessAddress: TProcessAddress,
            message: string,
        ) => unknown,
    ): Promise<() => Promise<void>> {
        const onMessage = (
            message: string,
        ): void => {
            const index = message.indexOf(':');

            const [skipProcessAddress, message_] = index !== -1
                ? [message.slice(0, index), message.slice(index + 1)]
                : [message, ''];

            callback(
                skipProcessAddress as TProcessAddress,
                message_,
            );
        };

        try {
            // A literal channel: Bun's subscribe is SUBSCRIBE, so a pattern like `~*` matches nothing.
            await this.pubSub.subscribe(`~${channel}`, onMessage);
        } catch {
            console.log(`Error caught while subscribing to websocket channel event '${channel}'`);
        }

        // Removes only this callback, so a newer subscription to the channel stays.
        return () => this.pubSub.unsubscribe(`~${channel}`, onMessage);
    }

    // ****************************************************************************
    // *** Network Token Events
    // ****************************************************************************

    /**
     * Publishes the current set of valid token values for a network.
     * Called by the portal whenever tokens are created, rotated, or deleted.
     */
    public async publishNetworkTokenEvent(
        networkId: TNetworkId_S,
        tokens: TNetworkToken_S[],
    ): Promise<void> {
        try {
            await this.pubSub
                .publish(
                    `:flux:network-tokens`,
                    JSON.stringify({ networkId, tokens }),
                );
        } catch (error) {
            console.error(`Failed to publish token event for network '${networkId}':`, error);
        }
    }

    /**
     * Subscribes to network token update events.
     * The mesh calls this to keep its local token cache in sync.
     */
    public subscribeToNetworkTokenEvents(
        callback: (
            networkId: TNetworkId_S,
            tokens: TNetworkToken_S[],
        ) => void,
    ): void {
        void this.pubSub
            .subscribe(
                `:flux:network-tokens`,
                (message: string) => {
                    try {
                        const parsed = JSON.parse(message) as { networkId: TNetworkId_S; tokens: TNetworkToken_S[]; };
                        callback(parsed.networkId, parsed.tokens);
                    } catch (error) {
                        console.error('Failed to parse network token event:', message, error);
                    }
                },
            );
    }

    /**
     * Persists the current set of valid token values for a network into a
     * Redis Set so that mesh processes can bootstrap their local caches after
     * a cold start (i.e. before any pub/sub event has been received).
     *
     * The key format is: `:flux:network-tokens/{networkId}/values`.
     *
     * Called by the portal on every token mutation alongside
     * {@link publishNetworkTokenEvent}.
     */
    public async setNetworkTokenValues(
        networkId: TNetworkId_S,
        tokens: TNetworkToken_S[],
    ): Promise<void> {
        const key = `:flux:network-tokens/${networkId}/values`;

        await this.hash.del(key);

        if (tokens.length > 0) {
            await this.hash.sadd(key, ...tokens);
        }
    }

    /**
     * Reads the set of valid token values for a network from the persistent
     * Redis Set written by the portal.
     *
     * Used by {@link NetworkTokenCache} for cold-start bootstrapping.
     */
    public async getNetworkTokenValues(
        networkId: TNetworkId_S,
    ): Promise<TNetworkToken_S[]> {
        const key = `:flux:network-tokens/${networkId}/values`;
        const members = await this.hash.smembers(key);

        return members as TNetworkToken_S[];
    }

    // ****************************************************************************
    // *** Publish Directly to Address - Custom messages
    // ****************************************************************************
    public async publishCustom(
        subChannel: 'kick-client-agent' | 'kick-client-authority' | 'revoke-channel-agent',
        destinationProcessAddress: TProcessAddress,
        message: string,
    ): Promise<number> {
        return await this.pubSub
            .publish(
                `~${subChannel}/${destinationProcessAddress}`,
                message,
            );
    }

    public subscribeToCustom(
        subChannel: 'kick-client-agent' | 'kick-client-authority' | 'revoke-channel-agent',
        destinationProcessAddress: TProcessAddress,
        callback: (data: string) => void,
    ): void {
        void this.pubSub
            .subscribe(
                `~${subChannel}/${destinationProcessAddress}`,
                callback,
            );
    }

    // ****************************************************************************
    // *** Publish to anyone listening
    // ****************************************************************************
    public async publishGlobal(
        networkId: TNetworkId_S,
        channel:
            'agent-count-change' |
            `agent-throughput` |
            'agent-created' |
            'agent-deleted' |
            'authority-count-change' |
            'authority-created' |
            'authority-deleted' |
            'channel-created' |
            'channel-usage' |
            'channel-count' |
            'channel-updated' |
            'channel-deleted',
        message: string,
    ): Promise<number> {
        return await this.pubSub
            .publish(
                `+/networks/${networkId}/${channel}`,
                message,
            );
    }

    public subscribeGlobal(
        networkId: TNetworkId_S,
        channel:
            'agent-count-change' |
            `agent-throughput` |
            'agent-created' |
            'agent-deleted' |
            'authority-count-change' |
            'authority-created' |
            'authority-deleted' |
            'channel-created' |
            'channel-usage' |
            'channel-count' |
            'channel-updated' |
            'channel-deleted',
        callback: (data: string) => void,
    ): Promise<void> {
        return this.pubSub
            .subscribe(
                `+/networks/${networkId}/${channel}`,
                callback,
            );
    }

    // ****************************************************************************
    // *** Publish Directly to Address
    // ****************************************************************************

    /**
     * Publishes a message directly to an address.
     */
    public async directPublish(
        address: TAddress | TProcessAddress | TProcessInbox,
        message: string,
    ): Promise<void> {
        try {
            await this.pubSub.publish(address, message);
        } catch {
            console.error(`Publish failed on address: ${address}`);
        }
    }

    /**
     * Subscribes to messages on a Redis channel.
     */
    public subscribe(
        channelId: TProcessAddress | TClientId | TProcessInbox,
        callback: MessageCallback
    ): void {
        const redisCallback = (message: string) => callback(message);

        void this.pubSub
            .subscribe(channelId, redisCallback)
            .catch(() => {
                console.log('error caught #2');
            });
    }

    /**
     * Unsubscribes from messages on a Redis channel.
     */
    public unsubscribe(
        channelId: string,
        callback: MessageCallback,
    ): void {
        void this.pubSub
            .unsubscribe(channelId, callback)
            .catch(() => {
                console.log('error caught #1');
            });
    }

    // ****************************************************************************
    // *** Channel Delivery (ADR-0005)
    // ****************************************************************************

    /**
     * Publishes on a Redis channel that only interested Processes subscribe to.
     */
    public async publishToRedisChannel(
        redisChannel: string,
        message: string,
    ): Promise<void> {
        await this.pubSub.publish(redisChannel, message);
    }

    /**
     * Subscribes to a Redis channel and resolves once the subscription is active.
     */
    public subscribeToRedisChannel(
        redisChannel: string,
        callback: MessageCallback,
    ): Promise<void> {
        return this.pubSub.subscribe(redisChannel, callback);
    }

    public unsubscribeFromRedisChannel(
        redisChannel: string,
        callback: MessageCallback,
    ): Promise<void> {
        return this.pubSub.unsubscribe(redisChannel, callback);
    }

    /**
     * Subscribes to data packets published on a specific network channel.
     * Invokes the callback with the raw data string from each packet.
     *
     * The mesh skips the Redis copy of a Channel message when no listener needs it
     * (ADR-0005). This subscriber announces itself on the Channel's membership key, so
     * the mesh Processes publish to Redis while it listens. It answers each `+` from a
     * Process that opens the Channel later, so that Process learns about it too.
     */
    public async subscribeToNetworkChannel(
        networkId: string,
        channelName: string,
        callback: (
            clientId: TClientId,
            data: string,
        ) => void,
    ): Promise<void> {
        const topic: string = channelTopic(networkId as TNetworkId_S, channelName as TChannelName);
        const listenerAddress: string = `sniffer/${crypto.randomUUID()}`;

        const onTraffic: MessageCallback = (message: string) => {
            // Message format: {header}:nc-on-pub:{clientId}:{channelName}:{data}
            const splitMessageResult: ISplitMessageResult = splitOrThrowMessage(message as TMessageConstruct);

            callback(
                splitMessageResult.clientId,
                splitMessageResult.data,
            );
        };

        const onMembership: MessageCallback = (payload: string) => {
            if (payload.startsWith('+') && (payload !== `+${listenerAddress}`)) {
                void this.pubSub.publish(channelMembershipKey(topic), `+${listenerAddress}`);
            }
        };

        try {
            await this.pubSub.subscribe(channelMembershipKey(topic), onMembership);
            await this.pubSub.subscribe(channelTrafficKey(topic), onTraffic);
            await this.pubSub.publish(channelMembershipKey(topic), `+${listenerAddress}`);

            this.networkChannelListeners.set(callback, { topic, listenerAddress, onTraffic, onMembership });
        } catch (error) {
            console.error(`Failed to subscribe to network channel '${networkId}/${channelName}':`, error);
        }
    }

    /**
     * Unsubscribes a callback from data packets on a specific network channel.
     */
    public unsubscribeFromNetworkChannel(
        networkId: string,
        channelName: string,
        callback: (
            clientId: TClientId,
            data: string,
        ) => void,
    ): void {
        const listener: INetworkChannelListener | undefined = this.networkChannelListeners.get(callback);

        if (!listener) {
            return;
        }

        this.networkChannelListeners.delete(callback);

        Promise
            .all([
                this.pubSub.publish(channelMembershipKey(listener.topic), `-${listener.listenerAddress}`),
                this.pubSub.unsubscribe(channelTrafficKey(listener.topic), listener.onTraffic),
                this.pubSub.unsubscribe(channelMembershipKey(listener.topic), listener.onMembership),
            ])
            .catch((error: unknown) => {
                console.error(`Failed to unsubscribe from network channel '${networkId}/${channelName}':`, error);
            });
    }

    /**
     * Disconnects the Redis cache and pub/sub.
     * 
     * @returns { Promise<void> }
     */
    public async disconnect(

    ): Promise<void> {
        this.cacheClient.disconnect();
        await this.pubSub.disconnect();
    }
}
