/**
 * Delivers Channel messages along the Delivery Paths of ADR-0005:
 *
 * - `local`: Members on this Process, through the Bun topic publish.
 * - `machine`: Member Processes on this Machine, through the machine path (Unix socket).
 * - `mesh`: one publish on the Channel's own Redis channel. Only Processes that hold
 *   Members subscribe to it, so no Process without Members receives the message.
 *
 * The mesh publish is skipped when the local and machine paths served every listener.
 * Listeners are the other Member Processes and the Portal's live packet views; both
 * announce themselves on the Channel's membership key. Peers that the machine path
 * already served are listed in the frame header and drop the Redis copy.
 */
import {
    type TAddress,
    type TChannelName,
    type TMachineAddress,
    type TNetworkId_S,
    type TProcessAddress,
    splitProcessAddress,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import type { RedisConnection } from '../redis/redis-connection.class';
import type { MachinePath } from '../machine-path/machine-path.class';
import {
    type IChannelFrame,
    encodeChannelFrame,
} from '../machine-path/frame.utils';
import { DuplicateFilter } from './duplicate-filter.class';
import {
    channelMembershipKey as membershipKey,
    channelTopic,
    channelTrafficKey as trafficKey,
} from './channel-keys.utils';

interface IOpenChannel {
    ready: Promise<void>;
    // Processes, other than this one, that hold Members of the Channel, and Portal packet views.
    memberProcesses: Set<TProcessAddress>;
    onTraffic: (payload: string) => void;
    onMembership: (payload: string) => void;
}

export interface IChannelMemberSource {
    readNetworkChannelMemberAddresses(
        networkId: TNetworkId_S,
        channelName: TChannelName,
    ): Promise<TAddress[]>;
}

export interface IChannelTopicServer {
    publish(
        topic: string,
        message: string,
    ): unknown;
    subscriberCount(
        topic: string,
    ): number;
}

export class ChannelDelivery {
    private readonly channels: Map<string, IOpenChannel> = new Map();
    // A re-open waits for the close before it, so peers read our `-` before our `+`.
    private readonly closing: Map<string, Promise<void>> = new Map();
    private readonly duplicateFilter: DuplicateFilter = new DuplicateFilter();
    private readonly machineAddress: TMachineAddress;
    private readonly sweepTimer: ReturnType<typeof setInterval>;

    constructor(
        private readonly redisConnection: RedisConnection,
        private readonly topicServer: IChannelTopicServer,
        private readonly machinePath: MachinePath,
        private readonly memberSource: IChannelMemberSource,
        private readonly processAddress: TProcessAddress,
    ) {
        this.machineAddress = splitProcessAddress(this.processAddress)[0];
        this.sweepTimer = setInterval(() => this.duplicateFilter.sweep(), 30_000);
    }

    /**
     * Called after a local Member joined. The first local Member opens the Channel on
     * this Process: subscribe, seed the membership cache, announce. Resolves once the
     * subscription is active, so the join may be acked to the Client.
     */
    public addLocalMember(
        networkId: TNetworkId_S,
        channelName: TChannelName,
    ): Promise<void> {
        const topic: string = channelTopic(networkId, channelName);
        const existing: IOpenChannel | undefined = this.channels.get(topic);

        if (existing) {
            return existing.ready;
        }

        const channel: IOpenChannel = {
            ready: Promise.resolve(),
            memberProcesses: new Set(),
            onTraffic: (payload: string) => this.receiveFromMesh(topic, payload),
            onMembership: (payload: string) => this.receiveMembership(channel, payload),
        };

        channel.ready = (this.closing.get(topic) ?? Promise.resolve())
            .then(() => this.open(networkId, channelName, topic, channel))
            .catch((error: unknown) => {
                // Let the next join retry instead of caching the failure.
                this.channels.delete(topic);
                throw error;
            });
        this.channels.set(topic, channel);

        return channel.ready;
    }

    /**
     * Called after a local Member left (or disconnected). The last local Member closes
     * the Channel on this Process.
     */
    public removeLocalMember(
        networkId: TNetworkId_S,
        channelName: TChannelName,
    ): void {
        const topic: string = channelTopic(networkId, channelName);
        const channel: IOpenChannel | undefined = this.channels.get(topic);

        if (!channel || (this.topicServer.subscriberCount(topic) > 0)) {
            return;
        }

        this.channels.delete(topic);

        const closed: Promise<void> = channel.ready
            .then(async () => {
                await this.redisConnection.publishToRedisChannel(membershipKey(topic), `-${this.processAddress}`);
                await this.redisConnection.unsubscribeFromRedisChannel(trafficKey(topic), channel.onTraffic);
                await this.redisConnection.unsubscribeFromRedisChannel(membershipKey(topic), channel.onMembership);
            })
            .catch((error: unknown) => {
                PicoLogger.error(`Failed to close channel '${topic}': ${String(error)}`, 'channel-delivery');
            })
            .finally(() => {
                if (this.closing.get(topic) === closed) {
                    this.closing.delete(topic);
                }
            });

        this.closing.set(topic, closed);
    }

    /**
     * Publishes a Member's message. The sender is excluded from local delivery.
     */
    public publish(
        sender: {
            publish(topic: string, message: string): unknown;
        },
        senderClientId: string,
        sequence: number,
        networkId: TNetworkId_S,
        channelName: TChannelName,
        message: string,
    ): void {
        const topic: string = channelTopic(networkId, channelName);
        const listeners: Set<TProcessAddress> = this.channels.get(topic)?.memberProcesses ?? new Set();

        // * local
        sender.publish(topic, message);

        // * machine
        const servedByMachinePath: TProcessAddress[] = [];
        const frame: string = encodeChannelFrame({
            topic,
            senderClientId,
            sequence,
            message,
        });

        for (const peer of listeners) {
            // Listeners also include Portal packet views, whose addresses are not Process addresses.
            if (!peer.startsWith(`${this.machineAddress}/`)) {
                continue;
            }

            if (this.machinePath.send(peer, frame) && this.machinePath.isSettled(peer)) {
                servedByMachinePath.push(peer);
            }
        }

        // * mesh
        // ponytail: a listener that opened the Channel a moment ago and whose `+` is not read
        // yet misses this message. That is a publish concurrent with a join (at-most-once, ADR-0001).
        if (servedByMachinePath.length === listeners.size) {
            return;
        }

        void this.redisConnection
            .publishToRedisChannel(
                trafficKey(topic),
                `${this.processAddress};${senderClientId};${sequence};${servedByMachinePath.join(',')}:${message}`,
            )
            .catch(() => {
                PicoLogger.error(`Mesh path publish failed on channel '${topic}'`, 'channel-delivery');
            });
    }

    /**
     * Entry point for Channel frames that arrive over the machine path.
     */
    public receiveFromMachine(
        frame: IChannelFrame,
    ): void {
        this.deliverLocally(frame.topic, frame.senderClientId, frame.sequence, frame.message);
    }

    public stop(
    ): void {
        clearInterval(this.sweepTimer);
    }

    // ****************************************************************************
    // *** Internal Helpers
    // ****************************************************************************

    private async open(
        networkId: TNetworkId_S,
        channelName: TChannelName,
        topic: string,
        channel: IOpenChannel,
    ): Promise<void> {
        // Subscribe before the seed read and the announcement, so no membership change is missed.
        await this.redisConnection.subscribeToRedisChannel(membershipKey(topic), channel.onMembership);
        await this.redisConnection.subscribeToRedisChannel(trafficKey(topic), channel.onTraffic);

        const memberAddresses: TAddress[] = await this.memberSource
            .readNetworkChannelMemberAddresses(
                networkId,
                channelName,
            );

        for (const address of memberAddresses) {
            const memberProcess: TProcessAddress = address.slice(0, address.lastIndexOf('/')) as TProcessAddress;

            if (memberProcess !== this.processAddress) {
                channel.memberProcesses.add(memberProcess);
            }
        }

        await this.redisConnection.publishToRedisChannel(membershipKey(topic), `+${this.processAddress}`);
    }

    private receiveMembership(
        channel: IOpenChannel,
        payload: string,
    ): void {
        const memberProcess: TProcessAddress = payload.slice(1) as TProcessAddress;

        if (memberProcess === this.processAddress) {
            return;
        }

        if (payload.startsWith('+')) {
            channel.memberProcesses.add(memberProcess);
        } else if (payload.startsWith('-')) {
            channel.memberProcesses.delete(memberProcess);
        }
    }

    private receiveFromMesh(
        topic: string,
        payload: string,
    ): void {
        // Header: {senderProcess};{senderClientId};{sequence};{servedByMachinePath,...}
        const headerEnd: number = payload.indexOf(':');

        if (headerEnd === -1) {
            return;
        }

        const header: string[] = payload.slice(0, headerEnd).split(';');

        if (
            (header.length !== 4) ||
            (header[0] === this.processAddress) ||
            header[3].split(',').includes(this.processAddress)
        ) {
            return;
        }

        this.deliverLocally(topic, header[1], Number(header[2]), payload.slice(headerEnd + 1));
    }

    private deliverLocally(
        topic: string,
        senderClientId: string,
        sequence: number,
        message: string,
    ): void {
        // A frame for a Channel this Process no longer holds Members of is stale.
        if (!this.channels.has(topic) || !this.duplicateFilter.accept(senderClientId, sequence)) {
            return;
        }

        this.topicServer.publish(topic, message);
    }
}
