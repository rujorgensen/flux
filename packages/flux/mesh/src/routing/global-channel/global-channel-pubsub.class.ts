/**
 * 1. Detects global events and publishes them to all clients subscribed to the websocket channel system.
 * 
 * 2.   Sends messages to all nodes in the cluster, and when reached, publishes locally 
 *      on the server channel to everyone subscribed.
 */

import type { TProcessAddress } from '@flux/shared/types';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { RedisConnection } from '../redis/redis-connection.class';

export type TGlobalChannel = string & { __brand: 'global-channel'; };

type TWebsocketData = {};
export class GlobalChannelPubsub {

    // Each channel's Redis subscription, which resolves with its end function.
    private readonly listening: Map<string, Promise<() => Promise<void>>> = new Map();

    constructor(
        private readonly redisConnection: RedisConnection,
        private readonly bunServer: Bun.Server<TWebsocketData>,
        private readonly processAddress: TProcessAddress,
    ) { }

    /**
     * Forwards the channel's events from other processes to the local subscribers.
     * Call it when a local websocket subscribes to the channel. A second call
     * waits for the same subscription.
     */
    public async listen(
        channel: TGlobalChannel,
    ): Promise<void> {
        let subscription: Promise<() => Promise<void>> | undefined = this.listening.get(channel);

        if (!subscription) {
            subscription = this.redisConnection.subscribeWebsocketChannelEvent(
                channel,
                (
                    skipProcessAddress: TProcessAddress,
                    message: string,
                ): void => {
                    // The publishing process already published it locally
                    if (this.processAddress === skipProcessAddress) {
                        return;
                    }

                    this.bunServer.publish(
                        channel,
                        message,
                    );
                },
            );
            this.listening.set(channel, subscription);
        }

        await subscription;
    }

    /**
     * Stops forwarding the channel's events: call it when no local websocket
     * needs them any more.
     */
    public async unlisten(
        channel: TGlobalChannel,
    ): Promise<void> {
        const subscription: Promise<() => Promise<void>> | undefined = this.listening.get(channel);

        this.listening.delete(channel);

        if (subscription) {
            await (await subscription)();
        }
    }

    /**
     * Publishes a message to the given channel.
     * 
     * @param { string } channel - The channel name to publish to
     * @param { string } message - The message to publish
     * @param { TConnectedClientSocket } [ws] - Optional websocket to skip when publishing locally
     * 
     * @returns { Promise<void> }
     */
    public async publish(
        channel: string,
        message: string,
        ws?: TConnectedClientSocket,
    ): Promise<void> {
        // Publish locally on the process to everyone but the client (if a client is provided)
        (ws ?? this.bunServer).publish(
            channel,
            message,
        );

        // Publish globally to clients connected to other processes.
        await this.redisConnection.publishWebsocketChannelEvent(
            this.processAddress, // The event is already sent to the local process
            channel as TGlobalChannel,
            message,
        );
    }
}
