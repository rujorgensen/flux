/**
 * This is the class exposed to the user. It represents an authority connection to the network
 */
import {
    FluxNetworkChannel,
    type FluxWebSocketConnection,
    NetworkChannelEventEmitter,
} from '@flux/shared/connection';
import {
    type TAddress,
    type TChannelName,
    AUTHORITY_ON_AGENT_CONNECTED,
    AUTHORITY_ON_AGENT_DISCONNECTED,
    validateChannelNameOrThrow,
} from '@flux/shared/types';
import { EventEmitter } from '@flux/shared/utils';

/** An Agent session of the network: its address, and the claim the Authority returned for it. */
export interface IAgentSession {
    readonly address: TAddress;
    readonly claim: string | undefined;
}

export class FluxAuthorityNetworkConnection {

    public readonly networkChannelEventEmitter: NetworkChannelEventEmitter<{
        createChannel: TChannelName,
        emptyChannel: TChannelName,
    }>;

    private readonly agentEvents: EventEmitter<{ connected: IAgentSession; disconnected: TAddress; }> = new EventEmitter();
    private agentEventsSubscribed: boolean = false;

    constructor(
        protected readonly _fluxWebSocketConnection: FluxWebSocketConnection,
    ) {
        this.networkChannelEventEmitter = new NetworkChannelEventEmitter(
            this._fluxWebSocketConnection,
        );
    }

    /**
     * An Agent of the network connected. `claim` is what `authorizeAgentConnection`
     * returned for it, so you can map your own session to its address.
     */
    public onAgentConnected(
        fn: (agent: IAgentSession) => void,
    ): void {
        this.subscribeToAgentEvents();
        this.agentEvents.on('connected', fn);
    }

    /**
     * An Agent of the network is gone: it disconnected, was kicked, or its Mesh
     * Process died.
     */
    public onAgentDisconnected(
        fn: (address: TAddress) => void,
    ): void {
        this.subscribeToAgentEvents();
        this.agentEvents.on('disconnected', fn);
    }

    /**
     * Removes an Agent of the network from one channel, without a disconnect.
     * Its handle gets `onRevoked`. The Agent may join again, and then you are
     * asked again in `authorizeChannelAccess`.
     */
    public removeAgentFromChannel(
        address: TAddress,
        channelName: TChannelName,
    ): void {
        this._fluxWebSocketConnection
            .revokeChannelAccess(address, channelName);
    }

    /**
     * Removes an agent from the network.
     * 
     * @param { TAddress } id - The ID of the agent to disconnect
     */
    public disconnectAgent(
        id: TAddress,
    ): void {
        this._fluxWebSocketConnection
            .disconnectAgent(id);
    }

    /**
     * Creates a Broadcast (ADR-0006). It lives until `deleteBroadcast`, also
     * with no Broadcaster and no Receivers. Creating one that exists is not an error.
     */
    public createBroadcast(
        broadcastName: string,
    ): Promise<void> {
        return this._fluxWebSocketConnection.createBroadcast(broadcastName);
    }

    /**
     * Deletes a Broadcast. Its Members get the `deleted` event.
     */
    public deleteBroadcast(
        broadcastName: string,
    ): Promise<void> {
        return this._fluxWebSocketConnection.deleteBroadcast(broadcastName);
    }

    /**
     * Joins a channel on the network.
     */
    private subscribeToAgentEvents(): void {
        if (this.agentEventsSubscribed) {
            return;
        }

        this.agentEventsSubscribed = true;
        this._fluxWebSocketConnection.interceptPackageTypeMessages(AUTHORITY_ON_AGENT_CONNECTED, (message: string): void => {
            try {
                const { address, claim } = JSON.parse(message) as { address: TAddress; claim?: string; };

                this.agentEvents.emit('connected', { address, claim });
            } catch {
                // Not from this Mesh version: ignore.
            }
        });
        this._fluxWebSocketConnection.interceptPackageTypeMessages(AUTHORITY_ON_AGENT_DISCONNECTED, (address: string): void => {
            this.agentEvents.emit('disconnected', address as TAddress);
        });
        this._fluxWebSocketConnection.subscribeToAgentEvents();
    }

    public getChannel(
        channelName: string,
    ): FluxNetworkChannel {
        if (!validateChannelNameOrThrow(channelName)) {
            throw new Error('Will not actually be thrown');
        }

        return new FluxNetworkChannel(
            channelName,
            this._fluxWebSocketConnection,
        );
    }
}
