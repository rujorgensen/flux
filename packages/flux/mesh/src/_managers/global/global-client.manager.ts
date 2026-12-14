/**
 * Global client manager.
 * 
 * Routes kick event to the process on which the client is connected.
 */
import {
    type TAddress,
    type TChannelName,
    type TClientId,
    type TNetworkId_S,
    type TProcessAddress,
    splitAddressOrThrow,
} from '@flux/shared/types';
import { RedisConnection } from '../../routing/redis/redis-connection.class';
import { readProcessAddress } from '../../routing/addressing.utils';
import { NetworkAgentRedisService } from '@flux/mesh/store/redis/network-agent';
import { NetworkAuthorityRedisService } from '@flux/mesh/store/redis/network-authority';
import { NetworkChannelService } from '@flux/mesh/store/redis/network-channel';

export class GlobalClientManager {
    private readonly processAddress: TProcessAddress = readProcessAddress();

    private readonly networkAgentRedisService: NetworkAgentRedisService;
    private readonly networkAuthorityRedisService: NetworkAuthorityRedisService;
    private readonly networkChannelService: NetworkChannelService;

    constructor(
        private readonly _redisConnection: RedisConnection,
    ) {
        this.networkAgentRedisService = new NetworkAgentRedisService(this._redisConnection);
        this.networkAuthorityRedisService = new NetworkAuthorityRedisService(this._redisConnection);
        this.networkChannelService = new NetworkChannelService(this._redisConnection);
    }

    /**
     * Sends a global message to kick a client.
     * 
     * @param { TAddress } agentAddress
     * 
     * @returns { Promise<void> }
     */
    public async kickClient(
        type: 'agent' | 'authority',
        agentAddress: TAddress,
        // From an Authority: only an Agent of this network may be kicked. The
        // Portal passes none.
        onlyInNetworkId?: TNetworkId_S,
    ): Promise<void> {
        const [machineAddress, processId, clientId] = splitAddressOrThrow(agentAddress);
        const processAddress: TProcessAddress = `${machineAddress}/${processId}`;

        const receivers = await this._redisConnection
            .publishCustom(
                `kick-client-${type}`,
                processAddress,
                onlyInNetworkId ? `${clientId}:${onlyInNetworkId}` : clientId,
            );

        if (receivers === 0) {
            // We failed to find the owner process, we have to do the cleanup here
            switch (type) {
                case 'agent': {
                    const networkId = await this.networkAgentRedisService
                        .readAgentNetworkIdByClientIdOrThrow(clientId);

                    if (onlyInNetworkId && (networkId !== onlyInNetworkId)) {
                        return;
                    }

                    // The owning process is gone and will never drop this agent's channel
                    // memberships, so they would never fall to zero. Do it here.
                    await this.networkChannelService
                        .leaveAllNetworkChannels(
                            networkId,
                            agentAddress,
                            await this.networkChannelService
                                .readChannelNamesForClientId(
                                    networkId,
                                    clientId,
                                ),
                        );

                    await this.networkAgentRedisService
                        .unregisterAgentOrThrow(
                            clientId,
                            networkId,
                        );
                    break;
                }
                case 'authority': {
                    await this.networkAuthorityRedisService
                        .unregisterAuthority(
                            clientId,
                        );
                    break;
                }
                default: {
                    // oxlint-disable-next-line typescript/restrict-template-expressions
                    throw new Error(`Unknown client type: ${type}`);

                }
            }
        }
    }

    /**
     * On event on this process.
     */
    public onKickClient(
        type: 'agent' | 'authority',
        onKickCallback: (clientAddress: TClientId, onlyInNetworkId?: TNetworkId_S) => void,
    ): void {
        // Listen to remote. `{clientId}` from the Portal, `{clientId}:{networkId}` from an Authority.
        this._redisConnection
            .subscribeToCustom(
                `kick-client-${type}`,
                this.processAddress,
                (
                    payload: string,
                ) => {
                    const colon: number = payload.indexOf(':');

                    if (colon < 0) {
                        onKickCallback(payload as TClientId);
                    } else {
                        onKickCallback(payload.slice(0, colon) as TClientId, payload.slice(colon + 1) as TNetworkId_S);
                    }
                },
            );
    }

    /** Removes an Agent of `networkId` from one channel, on the Process that holds its socket (#555). */
    public async revokeChannel(
        agentAddress: TAddress,
        networkId: TNetworkId_S,
        channelName: TChannelName,
    ): Promise<void> {
        const [machineAddress, processId, clientId] = splitAddressOrThrow(agentAddress);

        // No receiver: the Process is gone, and so is the socket's membership.
        await this._redisConnection
            .publishCustom(
                'revoke-channel-agent',
                `${machineAddress}/${processId}`,
                JSON.stringify({ clientId, networkId, channelName }),
            );
    }

    public onRevokeChannel(
        callback: (clientId: TClientId, networkId: TNetworkId_S, channelName: TChannelName) => void,
    ): void {
        this._redisConnection
            .subscribeToCustom(
                'revoke-channel-agent',
                this.processAddress,
                (
                    payload: string,
                ) => {
                    const { clientId, networkId, channelName } = JSON.parse(payload) as { clientId: TClientId; networkId: TNetworkId_S; channelName: TChannelName; };

                    callback(clientId, networkId, channelName);
                },
            );
    }
}