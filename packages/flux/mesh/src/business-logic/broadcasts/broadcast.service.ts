/**
 * Broadcast model in the Mesh (ADR-0006): the Authority creates and deletes a
 * Broadcast, grants each Agent the Broadcaster seat or receive rights, and every
 * Member gets the live / offline state. The Media Relay moves the Frames; this
 * service only keeps the model.
 *
 * A seat must never stay held by a socket that is gone, because Receivers would
 * see a dead Broadcast as live. So:
 * - the role is recorded on the socket before Redis is written, so a close
 *   always frees what was written;
 * - a join checks after each await that its socket is still open;
 * - the operations of one socket run one at a time;
 * - a Process frees the Members of a Process that crashed (`releaseProcess`);
 * - the Authority's latest Broadcaster grant takes the seat over, so a
 *   Broadcaster that reconnects gets the seat back from its old socket.
 */
import {
    type TBroadcastName,
    type TBroadcastOperation,
    type TBroadcastRole,
    type TBroadcastState,
    type TNetworkId_S,
    type TProcessAddress,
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
import type { BroadcastRepository, IProcessMember, TClaimSeatResult } from './broadcast.repository';

/** Asks the network's Authority which role, if any, the Agent gets. */
export type TAuthorizeBroadcastAccess = (
    ws: TConnectedClientSocket,
    name: TBroadcastName,
) => Promise<unknown>;

const AUTHORITY_OPERATIONS: ReadonlySet<string> = new Set([BROADCAST_CREATE, BROADCAST_DELETE]);

// Bun's ServerWebSocket.readyState for an open socket.
const OPEN: number = 1;

const broadcastTopic = (
    networkId: TNetworkId_S,
    name: TBroadcastName,
): TGlobalChannel => `networks/${networkId}/broadcasts/${name}` as TGlobalChannel;

export class BroadcastService {

    // The last queued operation of each socket.
    private readonly queues: WeakMap<TConnectedClientSocket, Promise<void>> = new WeakMap();

    constructor(
        private readonly _repository: BroadcastRepository,
        private readonly _globalChannelPubsub: GlobalChannelPubsub,
        private readonly _authorizeBroadcastAccess: TAuthorizeBroadcastAccess,
    ) { }

    /**
     * Handles `{op}:{name}` from a client and answers with `b-ok` or `b-err`.
     * The operations of one socket run in order, so a leave cannot overtake its join.
     */
    public handle(
        ws: TConnectedClientSocket,
        operation: TBroadcastOperation,
        name: string,
    ): Promise<void> {
        if (AUTHORITY_OPERATIONS.has(operation) && !ws.data.isAuthority) {
            ws.close(4000, 'Bad behavior');

            return Promise.resolve();
        }

        // `answer` never rejects, so the queue never breaks.
        const queued: Promise<void> = (this.queues.get(ws) ?? Promise.resolve())
            .then(() => this.answer(ws, operation, name));

        this.queues.set(ws, queued);

        return queued;
    }

    /**
     * Frees the seat and the receive rights of a closed socket.
     */
    public async leaveAll(
        ws: TConnectedClientSocket,
    ): Promise<void> {
        await Promise.allSettled(
            [...ws.data.broadcasts].map(([name, role]: [TBroadcastName, TBroadcastRole]): Promise<void> =>
                this.release({ networkId: ws.data.networkId, name, address: ws.data.address, role })),
        );
    }

    /**
     * Frees the seats and receive rights of a Process that crashed: its sockets
     * never ran their close handler.
     */
    public async releaseProcess(
        processAddress: TProcessAddress,
    ): Promise<void> {
        const members: IProcessMember[] = await this._repository.takeProcessMembers(processAddress);

        await Promise.allSettled(members.map((member: IProcessMember): Promise<void> => this.release(member)));
    }

    // ****************************************************************************
    // *** Internal Helpers
    // ****************************************************************************

    private async answer(
        ws: TConnectedClientSocket,
        operation: TBroadcastOperation,
        name: string,
    ): Promise<void> {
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

                // Forget the role only once Redis is updated: if the release fails,
                // the close handler tries again.
                await this.release({ networkId, name, address: ws.data.address, role });
                ws.data.broadcasts.delete(name);
                ws.unsubscribe(broadcastTopic(networkId, name));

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

        // The socket closed while the Authority answered, and its close handler has run.
        if (ws.readyState !== OPEN) {
            throw new Error('Socket closed');
        }

        const member: IProcessMember = { networkId: ws.data.networkId, name, address: ws.data.address, role };
        const topic: TGlobalChannel = broadcastTopic(member.networkId, name);
        const previousRole: TBroadcastRole | undefined = ws.data.broadcasts.get(name);

        // Subscribe before the state is read, so a change in between is not lost.
        ws.subscribe(topic);

        // Recorded before Redis is written: a close from now on frees it.
        ws.data.broadcasts.set(name, role);

        let state: TBroadcastState;
        try {
            await this._globalChannelPubsub.listen(topic);
            await this._repository.trackMember(member);
            state = role === 'broadcaster'
                ? await this.claimSeat(member)
                : await this.addReceiver(member);
        } catch (error) {
            if (previousRole === undefined) {
                ws.data.broadcasts.delete(name);
                ws.unsubscribe(topic);
            } else {
                ws.data.broadcasts.set(name, previousRole);
            }

            // Undo what may have been written, unless it was there before.
            if (previousRole !== role) {
                await this.release(member).catch(() => undefined);
            }

            throw error;
        }

        // The Authority can grant a different role on a later join.
        if ((previousRole !== undefined) && (previousRole !== role)) {
            await this.release({ ...member, role: previousRole });
        }

        // The socket closed during the writes. Its close handler may have run
        // before the seat was written, so free it again.
        if (ws.readyState !== OPEN) {
            await this.release(member);

            throw new Error('Socket closed');
        }

        return { role, state };
    }

    private async claimSeat(
        member: IProcessMember,
    ): Promise<TBroadcastState> {
        const result: TClaimSeatResult = await this._repository.claimSeat(member.networkId, member.name, member.address);

        if (result === 'not-found') {
            throw new Error('Broadcast not found');
        }

        if (result.previousHolder === undefined) {
            await this.publishState(member.networkId, member.name, 'live');
        } else if (result.previousHolder !== member.address) {
            // The old holder's socket keeps its record, but its release is a no-op now.
            PicoLogger.log(`Broadcaster seat of '${member.name}' moved from '${result.previousHolder}' to '${member.address}'`, 'broadcast');
            await this._repository.untrackMember({ ...member, address: result.previousHolder });
        }

        return 'live';
    }

    private async addReceiver(
        member: IProcessMember,
    ): Promise<TBroadcastState> {
        const state: TBroadcastState | undefined = await this._repository.addReceiver(member.networkId, member.name, member.address);

        if (state === undefined) {
            throw new Error('Broadcast not found');
        }

        return state;
    }

    private async release(
        member: IProcessMember,
    ): Promise<void> {
        if (member.role === 'receiver') {
            await this._repository.removeReceiver(member.networkId, member.name, member.address);
        } else if (await this._repository.releaseSeat(member.networkId, member.name, member.address)) {
            await this.publishState(member.networkId, member.name, 'offline');
        }

        await this._repository.untrackMember(member);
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
