import {
    type TAddress,
    type TChannelName,
    type TClientId,
    type TNetworkId_S,
    type TProcessId,
    type TMachineAddress,
    splitAddressOrThrow,
} from '@flux/shared/types';
import { RedisConnection } from '../routing/redis/redis-connection.class';
import { GlobalClientManager } from './global/global-client.manager';
import { LocalAgentManager } from './local/local-agent.manager';
import { readMachineAddress, readProcessId } from '../routing/addressing.utils';
import { TConnectedClientSocket } from '../connected-client-socket.types';
import { NetworkAgentService } from '../register/network-agent.service';

/** Removes an Agent socket of this Process from one channel. */
export type TRevokeLocalChannel = (clientId: TClientId, networkId: TNetworkId_S, channelName: TChannelName) => Promise<void>;

export class AgentManager {
    private readonly machineAddress: TMachineAddress = readMachineAddress();
    private readonly processAddress: TProcessId = readProcessId();

    private readonly _globalClientManager: GlobalClientManager;
    private readonly _localAgentManager: LocalAgentManager;

    constructor(
        private readonly _redisConnection: RedisConnection,
        private readonly _clientMap: Map<TClientId, TConnectedClientSocket>,
        private readonly _networkAgentService: NetworkAgentService,
        private readonly _revokeLocalChannel: TRevokeLocalChannel,
    ) {
        this._globalClientManager = new GlobalClientManager(this._redisConnection);
        this._localAgentManager = new LocalAgentManager(
            this._clientMap,
            this._networkAgentService,
        );

        // Subscribe to global events
        this._globalClientManager
            .onKickClient(
                'agent',
                this._localAgentManager.kickAgent.bind(this._localAgentManager),
            );
        this._globalClientManager
            .onRevokeChannel(
                (clientId: TClientId, networkId: TNetworkId_S, channelName: TChannelName) => void this._revokeLocalChannel(clientId, networkId, channelName),
            );
    }

    /**
     * Closes the Agent's socket. With `onlyInNetworkId` (an Authority's kick),
     * only an Agent of that network.
     */
    public kick(
        agentAddress: TAddress,
        onlyInNetworkId?: TNetworkId_S,
    ): void {
        const clientId: TClientId | undefined = this.localClientIdOf(agentAddress);

        if (clientId) {
            void this._localAgentManager
                .kickAgent(clientId, onlyInNetworkId);

            return;
        }

        // ! Route through Redis for now, but change to direct process connection
        void this._globalClientManager
            .kickClient(
                'agent',
                agentAddress,
                onlyInNetworkId,
            );
    }

    /** Removes an Agent of `networkId` from one channel (#555). */
    public revokeChannel(
        agentAddress: TAddress,
        networkId: TNetworkId_S,
        channelName: TChannelName,
    ): void {
        const clientId: TClientId | undefined = this.localClientIdOf(agentAddress);

        if (clientId) {
            void this._revokeLocalChannel(clientId, networkId, channelName);

            return;
        }

        void this._globalClientManager
            .revokeChannel(
                agentAddress,
                networkId,
                channelName,
            );
    }

    /** The client ID, when the socket is on this Process. */
    private localClientIdOf(
        agentAddress: TAddress,
    ): TClientId | undefined {
        const [machineAddress, processId, clientId] = splitAddressOrThrow(agentAddress);

        return ((machineAddress === this.machineAddress) && (processId === this.processAddress)) ? clientId : undefined;
    }
}
