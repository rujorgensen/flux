/**
 * Broadcast model in the Mesh (ADR-0006): the Authority creates and deletes a
 * Broadcast, grants each Agent the Broadcaster seat or receive rights, and every
 * Member gets the live / offline state. The Media Relay moves the Frames; this
 * service only keeps the model.
 */
import {
    type TAddress,
    type TBroadcastName,
    type TBroadcastOperation,
    type TBroadcastRole,
    type TBroadcastState,
    type TNetworkId_S,
    BROADCAST_CREATE,
    BROADCAST_DELETE,
    BROADCAST_ERROR,
    BROADCAST_JOIN,
    BROADCAST_OK,
    BROADCAST_STATE,
    isBroadcastName,
    isBroadcastRole,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import type { TConnectedClientSocket } from '../../connected-client-socket.types';
import type { GlobalChannelPubsub, TGlobalChannel } from '../../routing/global-channel/global-channel-pubsub.class';
import type { BroadcastRepository, TClaimSeatResult } from './broadcast.repository';

/** Asks the network's Authority which role, if any, the Agent gets. */
export type TAuthorizeBroadcastAccess = (
    ws: TConnectedClientSocket,
    name: TBroadcastName,
) => Promise<unknown>;

const AUTHORITY_OPERATIONS: ReadonlySet<string> = new Set([BROADCAST_CREATE, BROADCAST_DELETE]);

const broadcastTopic = (
    networkId: TNetworkId_S,
    name: TBroadcastName,
): TGlobalChannel => `networks/${networkId}/broadcasts/${name}` as TGlobalChannel;

export class BroadcastService {

    constructor(
        private readonly _repository: BroadcastRepository,
        private readonly _globalChannelPubsub: GlobalChannelPubsub,
        private readonly _authorizeBroadcastAccess: TAuthorizeBroadcastAccess,
    ) { }

    /**
     * Handles `{op}:{name}` from a client and answers with `b-ok` or `b-err`.
     */
    public async handle(
        ws: TConnectedClientSocket,
        operation: TBroadcastOperation,
        name: string,
    ): Promise<void> {
        if (AUTHORITY_OPERATIONS.has(operation) && !ws.data.isAuthority) {
            ws.close(4000, 'Bad behavior');

            return;
        }

        try {
            if (!isBroadcastName(name)) {
                throw new Error('Invalid Broadcast name');
            }

            ws.send(`${BROADCAST_OK}:${operation}:${name}${await this.run(ws, operation, name)}`);
        } catch (error) {
            const reason: string = error instanceof Error ? error.message : 'Unknown error';

            PicoLogger.warn(`Broadcast '${operation}' on '${name}' failed for '${ws.data.id}': ${reason}`, 'broadcast');
            ws.send(`${BROADCAST_ERROR}:${operation}:${name}:${reason}`);
        }
    }

    /**
     * Frees the seat and the receive rights of a closed socket.
     */
    public async leaveAll(
        ws: TConnectedClientSocket,
    ): Promise<void> {
        await Promise.allSettled(
            [...ws.data.broadcasts].map(([name, role]: [TBroadcastName, TBroadcastRole]): Promise<void> =>
                this.release(ws.data.networkId, name, ws.data.address, role)),
        );
    }

    // ****************************************************************************
    // *** Internal Helpers
    // ****************************************************************************

    /** Returns the suffix of the `b-ok` answer. */
    private async run(
        ws: TConnectedClientSocket,
        operation: TBroadcastOperation,
        name: TBroadcastName,
    ): Promise<string> {
        const networkId: TNetworkId_S = ws.data.networkId;

        switch (operation) {
            case BROADCAST_CREATE: {
                await this._repository.create(networkId, name);

                return '';
            }

            case BROADCAST_DELETE: {
                if (await this._repository.delete(networkId, name)) {
                    await this.publishState(networkId, name, 'deleted');
                }

                return '';
            }

            case BROADCAST_JOIN: {
                const { role, state } = await this.join(ws, name);

                return `:${role}:${state}`;
            }

            default: {
                // BROADCAST_LEAVE
                const role: TBroadcastRole | undefined = ws.data.broadcasts.get(name);

                if (role === undefined) {
                    throw new Error('Not a Member of the Broadcast');
                }

                ws.data.broadcasts.delete(name);
                ws.unsubscribe(broadcastTopic(networkId, name));
                await this.release(networkId, name, ws.data.address, role);

                return '';
            }
        }
    }

    private async join(
        ws: TConnectedClientSocket,
        name: TBroadcastName,
    ): Promise<{ role: TBroadcastRole; state: TBroadcastState; }> {
        const role: unknown = await this._authorizeBroadcastAccess(ws, name);

        if (!isBroadcastRole(role)) {
            throw new Error('Not authorized');
        }

        const networkId: TNetworkId_S = ws.data.networkId;
        const topic: TGlobalChannel = broadcastTopic(networkId, name);
        const previousRole: TBroadcastRole | undefined = ws.data.broadcasts.get(name);

        // Subscribe before the state is read, so a change in between is not lost.
        ws.subscribe(topic);
        await this._globalChannelPubsub.listen(topic);

        try {
            const state: TBroadcastState = role === 'broadcaster'
                ? await this.claimSeat(networkId, name, ws.data.address)
                : await this.addReceiver(networkId, name, ws.data.address);

            ws.data.broadcasts.set(name, role);

            // The Authority can grant a different role on a later join.
            if ((previousRole !== undefined) && (previousRole !== role)) {
                await this.release(networkId, name, ws.data.address, previousRole);
            }

            return { role, state };
        } catch (error) {
            if (previousRole === undefined) {
                ws.unsubscribe(topic);
            }

            throw error;
        }
    }

    private async claimSeat(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
    ): Promise<TBroadcastState> {
        const result: TClaimSeatResult = await this._repository.claimSeat(networkId, name, address);

        if (result === 'not-found') {
            throw new Error('Broadcast not found');
        }

        if (result === 'taken') {
            throw new Error('The Broadcaster seat is taken');
        }

        await this.publishState(networkId, name, 'live');

        return 'live';
    }

    private async addReceiver(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
    ): Promise<TBroadcastState> {
        const state: TBroadcastState | undefined = await this._repository.addReceiver(networkId, name, address);

        if (state === undefined) {
            throw new Error('Broadcast not found');
        }

        return state;
    }

    private async release(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        address: TAddress,
        role: TBroadcastRole,
    ): Promise<void> {
        if (role === 'receiver') {
            await this._repository.removeReceiver(networkId, name, address);

            return;
        }

        if (await this._repository.releaseSeat(networkId, name, address)) {
            await this.publishState(networkId, name, 'offline');
        }
    }

    private publishState(
        networkId: TNetworkId_S,
        name: TBroadcastName,
        state: TBroadcastState | 'deleted',
    ): Promise<void> {
        return this._globalChannelPubsub.publish(
            broadcastTopic(networkId, name),
            `${BROADCAST_STATE}:${name}:${state}`,
        );
    }
}
