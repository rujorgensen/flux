/**
 * Disconnects a local agent client, and cleans up all related state in redis and locally.
 */
import type { TClientId, TNetworkId_S } from '@flux/shared/types';
import { TConnectedClientSocket } from '../../connected-client-socket.types';
import { PicoLogger } from '@utils/pico-logger';
import { NetworkAgentService } from '../../register/network-agent.service';

export class LocalAgentManager {

    constructor(
        private readonly _clientMap: Map<TClientId, TConnectedClientSocket>,
        private readonly _networkAgentService: NetworkAgentService,
    ) {}

    public async kickAgent(
        clientId: TClientId,
        onlyInNetworkId?: TNetworkId_S,
    ): Promise<void> {
        const client: TConnectedClientSocket | undefined = this._clientMap
            .get(clientId);

        if (client) {
            // An Authority may kick only the Agents of its own network.
            if (onlyInNetworkId && (client.data.networkId !== onlyInNetworkId)) {
                PicoLogger.warn(`Refused a kick of '${clientId}' from an Authority of another network.`, 'agent-manager');

                return;
            }

            // Let the client know. The close handler cleans up, here and in Redis,
            // and tells the Authority once.
            client.close(1002, 'Kicked by process');

            return;
        }

        // The socket is gone, and its close handler cleaned up. Only the Portal
        // cleans up stale Redis state.
        if (onlyInNetworkId) {
            return;
        }

        PicoLogger.error(`We expected to find a client, but didn't. Cleaning up Redis.`, 'agent-manager');

        await this._networkAgentService
            .unregister(
                clientId,
            );
    }
}