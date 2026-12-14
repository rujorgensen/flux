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
 * - the operations of one socket on one Broadcast run one at a time;
 * - a Process frees the Members of a Process that crashed (`releaseProcess`),
 *   and its own entries for sockets that are gone (`releaseStaleMembers`),
 *   which also covers a restart with the same Process address;
 * - the Authority's latest Broadcaster grant takes the seat over, so a
 *   Broadcaster that reconnects gets the seat back from its old socket.
 */
import {
    type TAddress,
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
import { signRelayTicket } from '@flux/relay';
import type { IBroadcastLimits } from '@flux/mesh/store/redis/network-usage';
import type { BroadcastRepository, IProcessMember, TClaimSeatResult } from './broadcast.repository';

/** Where the Media Relay is, and the secret it shares with the Mesh. */
export interface IMediaRelayAccess {
    /**
     * The public WebSocket URL clients connect to, for a Relay on another host,
     * for example `wss://relay.example.com`. Without it, `/relay/` on the host
     * each client connected to.
     */
    readonly url: string | undefined;
    readonly secret: string;
}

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

    // The last queued operation of each socket, per Broadcast.
    private readonly queues: WeakMap<TConnectedClientSocket, Map<string, Promise<void>>> = new WeakMap();
    // Local Members per topic: the Redis subscription ends with the last one.
    private readonly topicMembers: Map<TGlobalChannel, number> = new Map();
    // Releases of closed sockets that still run: `drain` waits for them.
    private readonly closing: Set<Promise<void>> = new Set();

    constructor(
        private readonly _repository: BroadcastRepository,
        private readonly _globalChannelPubsub: GlobalChannelPubsub,
        private readonly _authorizeBroadcastAccess: TAuthorizeBroadcastAccess,
        // True while the socket with this address is connected to this Process.
        private readonly _isConnected: (address: TAddress) => boolean,
        // Without a Relay, a join works but no Frames can flow. A join waits
        // until the secret is known.
        private readonly _relay: Promise<IMediaRelayAccess | undefined>,
    ) { }

    /**
     * Handles `{op}:{name}` from a client and answers with `b-ok` or `b-err`.
     * The operations of one socket on one Broadcast run in order, so a leave
     * cannot overtake its join. Different Broadcasts run in parallel, so one
     * slow Authority answer does not delay the others.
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

        const queues: Map<string, Promise<void>> = this.queues.get(ws) ?? new Map();
        this.queues.set(ws, queues);

        // `answer` never rejects, so the queue never breaks.
        const queued: Promise<void> = (queues.get(name) ?? Promise.resolve())
            .then(() => this.answer(ws, operation, name));

        queues.set(name, queued);
        void queued.then(() => {
            if (queues.get(name) === queued) {
                queues.delete(name);
            }
        });

        return queued;
    }

    /**
     * Frees the seat and the receive rights of a closed socket.
     */
    public leaveAll(
        ws: TConnectedClientSocket,
    ): Promise<void> {
        const done: Promise<void> = Promise
            .allSettled(
                [...ws.data.broadcasts].map(([name, role]: [TBroadcastName, TBroadcastRole]): Promise<void> => {
                    this.releaseTopic(broadcastTopic(ws.data.networkId, name));

                    return this.release({ networkId: ws.data.networkId, name, address: ws.data.address, role });
                }),
            )
            .then(() => undefined);

        this.closing.add(done);
        void done.then(() => this.closing.delete(done));

        return done;
    }

    /** Waits for the releases of closed sockets: call it before Redis disconnects. */
    public async drain(
    ): Promise<void> {
        await Promise.allSettled([...this.closing]);
    }

    /**
     * Frees the seats and receive rights of a Process that crashed: its sockets
     * never ran their close handler. Throws if one could not be freed; its
     * entry stays for the next try.
     */
    public async releaseProcess(
        processAddress: TProcessAddress,
    ): Promise<void> {
        await this.releaseMembers(processAddress, () => true);
    }

    /**
     * Frees this Process's entries for sockets that are not connected: left by
     * a crash of an earlier run with the same address, or by a failed release.
     */
    public async releaseStaleMembers(
        processAddress: TProcessAddress,
    ): Promise<void> {
        await this.releaseMembers(processAddress, (member: IProcessMember): boolean => !this._isConnected(member.address));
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
                const { role, state, limits } = await this.join(ws, name);
                const relay: IMediaRelayAccess | undefined = await this._relay;

                if (!relay) {
                    return `:${role}:${state}`;
                }

                // The URL goes last: it holds colons.
                const ticket: string = signRelayTicket({
                    networkId,
                    broadcast: name,
                    role,
                    address: ws.data.address,
                    maxIngestKbps: role === 'broadcaster' ? limits.ingestKbps : undefined,
                }, relay.secret);

                return `:${role}:${state}:${ticket}:${relay.url ?? ws.data.relayUrl}`;
            }

            default: {
                // BROADCAST_LEAVE
                await this.leave(ws, name);

                return '';
            }
        }
    }

    private async leave(
        ws: TConnectedClientSocket,
        name: TBroadcastName,
    ): Promise<void> {
        const networkId: TNetworkId_S = ws.data.networkId;
        const role: TBroadcastRole | undefined = ws.data.broadcasts.get(name);

        if (role === undefined) {
            throw new Error('Not a Member of the Broadcast');
        }

        // Forget the role only once Redis is updated: if the release fails,
        // the close handler tries again.
        await this.release({ networkId, name, address: ws.data.address, role });
        ws.data.broadcasts.delete(name);
        ws.unsubscribe(broadcastTopic(networkId, name));
        this.releaseTopic(broadcastTopic(networkId, name));
    }

    /** Throws when the network's limits refuse the Broadcaster (FLUX-29). */
    private async checkBroadcasterLimits(
        ws: TConnectedClientSocket,
        name: TBroadcastName,
        limits: IBroadcastLimits,
        isBroadcaster: boolean,
    ): Promise<void> {
        const networkId: TNetworkId_S = ws.data.networkId;

        if ((limits.transferBytesPerMonth !== undefined) && (await this._repository.readEgressBytes(networkId) >= limits.transferBytesPerMonth)) {
            // A live Broadcast is cut at its next ticket renewal: the seat is freed and Receivers see it offline.
            if (isBroadcaster) {
                await this.leave(ws, name);
            }

            throw new Error('Transfer quota reached');
        }

        if (!isBroadcaster && (limits.liveBroadcasts !== undefined) && (await this._repository.countLiveExcept(networkId, name) >= limits.liveBroadcasts)) {
            throw new Error('Live Broadcast limit reached');
        }
    }

    private async join(
        ws: TConnectedClientSocket,
        name: TBroadcastName,
    ): Promise<{ role: TBroadcastRole; state: TBroadcastState; limits: IBroadcastLimits; }> {
        const role: unknown = await this._authorizeBroadcastAccess(ws, name);

        if (!isBroadcastRole(role)) {
            throw new Error('Not authorized');
        }

        const limits: IBroadcastLimits = await this._repository.readLimits(ws.data.networkId);

        if (role === 'broadcaster') {
            await this.checkBroadcasterLimits(ws, name, limits, ws.data.broadcasts.get(name) === 'broadcaster');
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
            await (previousRole === undefined ? this.retainTopic(topic) : this._globalChannelPubsub.listen(topic));
            await this._repository.trackMember(member);
            state = role === 'broadcaster'
                // A join on a socket that already is the Broadcaster (for a new
                // Relay ticket) keeps the seat, but must not take it back.
                ? await this.claimSeat(member, previousRole === 'broadcaster')
                : await this.addReceiver(member, limits.receiversPerBroadcast);
        } catch (error) {
            if (previousRole === undefined) {
                ws.data.broadcasts.delete(name);
                ws.unsubscribe(topic);
                this.releaseTopic(topic);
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

        return { role, state, limits };
    }

    private async releaseMembers(
        processAddress: TProcessAddress,
        isStale: (member: IProcessMember) => boolean,
    ): Promise<void> {
        const members: IProcessMember[] = (await this._repository.readProcessMembers(processAddress)).filter(isStale);
        // `release` forgets each entry once it is freed, so a failed one is tried again later.
        const results: PromiseSettledResult<void>[] = await Promise.allSettled(members.map((member: IProcessMember): Promise<void> => this.release(member)));
        const failed: number = results.filter((result: PromiseSettledResult<void>): boolean => result.status === 'rejected').length;

        if (failed > 0) {
            throw new Error(`Could not free ${failed} Broadcast entries of '${processAddress}'`);
        }
    }

    private retainTopic(
        topic: TGlobalChannel,
    ): Promise<void> {
        this.topicMembers.set(topic, (this.topicMembers.get(topic) ?? 0) + 1);

        return this._globalChannelPubsub.listen(topic);
    }

    private releaseTopic(
        topic: TGlobalChannel,
    ): void {
        const count: number = (this.topicMembers.get(topic) ?? 1) - 1;

        if (count > 0) {
            this.topicMembers.set(topic, count);

            return;
        }

        this.topicMembers.delete(topic);
        void this._globalChannelPubsub
            .unlisten(topic)
            .catch((error: unknown) => PicoLogger.warn(`Could not unsubscribe from '${topic}': ${String(error)}`, 'broadcast'));
    }

    private async claimSeat(
        member: IProcessMember,
        keepOnly: boolean,
    ): Promise<TBroadcastState> {
        const result: TClaimSeatResult = await this._repository.claimSeat(member.networkId, member.name, member.address, keepOnly);

        if (result === 'not-found') {
            throw new Error('Broadcast not found');
        }

        if (result === 'seat-taken') {
            throw new Error('Seat taken');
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
        maxReceivers: number | undefined,
    ): Promise<TBroadcastState> {
        const state: TBroadcastState | 'limit' | undefined = await this._repository.addReceiver(member.networkId, member.name, member.address, maxReceivers);

        if (state === undefined) {
            throw new Error('Broadcast not found');
        }

        if (state === 'limit') {
            throw new Error('Receiver limit reached');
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
