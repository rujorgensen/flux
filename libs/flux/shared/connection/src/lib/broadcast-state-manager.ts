/**
 * Client side of the Broadcast protocol (ADR-0006): sends create, delete, join
 * and leave, matches the Mesh's answers, keeps the joined Broadcasts, and
 * joins them again on a new socket.
 */
import {
    type TBroadcastName,
    type TBroadcastOperation,
    type TBroadcastState,
    BROADCAST_JOIN,
    BROADCAST_LEAVE,
    isBroadcastName,
    isBroadcastRole,
} from '@flux/shared/types';
import { PicoLogger } from '@utils/pico-logger';
import { type IRelayAccess, FluxBroadcast } from './flux-broadcast.class';
import { FrameCipher } from './frame-cipher';

type TSend = (message: string) => void;

interface IPendingRequest {
    readonly promise: Promise<string>;
    resolve(suffix: string): void;
    reject(error: Error): void;
}

// Longer than the Mesh's 5 s RPC timeout to the Authority, so its answer wins.
const REQUEST_TIMEOUT_MS: number = 7_000;

const isBroadcastState = (state: string | undefined): state is TBroadcastState => (state === 'live') || (state === 'offline');

// Refusals: the handle is dead. Any other join error (no Authority yet after a
// Mesh restart, an RPC timeout) passes, so the join is tried again.
// 'Seat taken': a newer Broadcaster has the seat.
const REFUSALS: ReadonlySet<string> = new Set(['Not authorized', 'Broadcast not found', 'Seat taken']);
const MIN_REJOIN_DELAY_MS: number = 1_000;
const MAX_REJOIN_DELAY_MS: number = 30_000;
/** The rest of a join answer: `{role}:{state}[:{ticket}:{url}]`. The URL holds colons, so it goes last. */
const parseJoinAnswer = (
    rest: string,
): { role: string | undefined; state: string | undefined; access: IRelayAccess | undefined; } => {
    const [role, state, ticket, ...url] = rest.split(':');

    return {
        role,
        state,
        access: (ticket && (url.length > 0)) ? { ticket, url: url.join(':') } : undefined,
    };
};

/** Splits `{op}:{name}:{rest}`; `rest` may hold more colons. */
const splitAnswer = (
    answer: string,
): { key: string; name: string; rest: string; } => {
    const [operation = '', name = '', ...rest] = answer.split(':');

    return { key: `${operation}:${name}`, name, rest: rest.join(':') };
};

export class BroadcastStateManager {

    private readonly pending: Map<string, IPendingRequest> = new Map();
    private readonly joined: Map<TBroadcastName, FluxBroadcast> = new Map();
    private readonly joining: Map<string, Promise<FluxBroadcast>> = new Map();
    private readonly rejoinDelays: Map<TBroadcastName, number> = new Map();

    /** `send` reads the current socket each time: it changes on a reconnect. */
    constructor(
        private readonly _send: () => TSend | undefined,
        // With a key, Frame payloads are encrypted end to end (ADR-0006).
        private readonly _secretKey: string | undefined,
    ) { }

    /**
     * Sends `{op}:{name}` and resolves with the rest of the `b-ok` answer, or
     * rejects with the `b-err` reason.
     */
    public request(
        operation: TBroadcastOperation,
        name: string,
    ): Promise<string> {
        if (!isBroadcastName(name)) {
            return Promise.reject(new Error(`Invalid Broadcast name '${name}': use letters, numbers and dashes, at most 100`));
        }

        const send: TSend | undefined = this._send();

        if (!send) {
            return Promise.reject(new Error('Not connected'));
        }

        const key: string = `${operation}:${name}`;
        const existing: IPendingRequest | undefined = this.pending.get(key);

        if (existing) {
            return existing.promise;
        }

        let resolve!: (suffix: string) => void;
        let reject!: (error: Error) => void;
        const promise: Promise<string> = new Promise<string>((resolve_, reject_) => {
            resolve = resolve_;
            reject = reject_;
        });

        const timeout: ReturnType<typeof setTimeout> = setTimeout(
            () => this.settle(key, (request) => request.reject(new Error(`Broadcast '${operation}' timed out for '${name}'`))),
            REQUEST_TIMEOUT_MS,
        );

        this.pending.set(key, {
            promise,
            resolve: (suffix: string) => {
                clearTimeout(timeout);
                resolve(suffix);
            },
            reject: (error: Error) => {
                clearTimeout(timeout);
                reject(error);
            },
        });

        send(key);

        return promise;
    }

    /** Joins once: a second call gets the same handle, also while the first is in flight. */
    public join(
        name: string,
    ): Promise<FluxBroadcast> {
        const existing: FluxBroadcast | undefined = this.joined.get(name as TBroadcastName);

        if (existing) {
            return Promise.resolve(existing);
        }

        const inFlight: Promise<FluxBroadcast> | undefined = this.joining.get(name);

        if (inFlight) {
            return inFlight;
        }

        const joining: Promise<FluxBroadcast> = this.joinOnce(name).finally(() => this.joining.delete(name));
        this.joining.set(name, joining);

        return joining;
    }

    private async joinOnce(
        name: string,
    ): Promise<FluxBroadcast> {
        const { role, state, access } = parseJoinAnswer(await this.request(BROADCAST_JOIN, name));

        if (!isBroadcastRole(role) || !isBroadcastState(state)) {
            throw new Error(`Unexpected join answer for Broadcast '${name}'`);
        }

        const broadcast: FluxBroadcast = new FluxBroadcast(
            name as TBroadcastName,
            role,
            state,
            {
                // An old handle must not end a newer join of the same name.
                leave: () => ((this.joined.get(broadcast.name) === broadcast) ? this.leave(name) : Promise.resolve()),
                refreshAccess: () => this.refreshAccess(broadcast),
                cipher: this._secretKey ? new FrameCipher(this._secretKey, name) : undefined,
            },
        );

        this.joined.set(broadcast.name, broadcast);
        broadcast.updateAccess(access);

        return broadcast;
    }

    public async leave(
        name: string,
    ): Promise<void> {
        // A join in flight would add its handle after this leave.
        const joining: Promise<FluxBroadcast> | undefined = this.joining.get(name);
        if (joining) {
            await joining.catch(() => undefined);
        }

        this.joined.get(name as TBroadcastName)?.close();
        this.joined.delete(name as TBroadcastName);

        await this.request(BROADCAST_LEAVE, name);
    }

    /**
     * The Mesh ties Broadcast membership to the socket: join every Broadcast
     * again on a new one. The answers arrive with no pending request and
     * update the existing handles.
     */
    public rejoin(
    ): void {
        const send: TSend | undefined = this._send();

        if (!send) {
            return;
        }

        for (const name of this.joined.keys()) {
            send(`${BROADCAST_JOIN}:${name}`);
        }
    }

    // ****************************************************************************
    // *** Messages from the Mesh (without the package type)
    // ****************************************************************************

    /** `{op}:{name}[:{role}:{state}]` */
    public onOk(
        answer: string,
    ): void {
        const { key, name, rest } = splitAnswer(answer);

        if (this.settle(key, (request) => request.resolve(rest))) {
            return;
        }

        const broadcast: FluxBroadcast | undefined = this.joined.get(name as TBroadcastName);

        if (!broadcast) {
            // A join that timed out here but that the Mesh granted later: undo it,
            // or the seat or receive rights stay with a socket that has no handle.
            if (key === `${BROADCAST_JOIN}:${name}`) {
                this._send()?.(`${BROADCAST_LEAVE}:${name}`);
            }

            return;
        }

        // The answer to a rejoin.
        this.rejoinDelays.delete(broadcast.name);
        const { state, access } = parseJoinAnswer(rest);
        if (isBroadcastState(state)) {
            broadcast.updateState(state);
        }

        broadcast.updateAccess(access);
    }

    /** `{op}:{name}:{reason}` */
    public onError(
        answer: string,
    ): void {
        const { key, name, rest } = splitAnswer(answer);

        if (this.settle(key, (request) => request.reject(new Error(rest)))) {
            return;
        }

        const broadcast: FluxBroadcast | undefined = this.joined.get(name as TBroadcastName);

        if (!broadcast || (key !== `${BROADCAST_JOIN}:${name}`)) {
            return;
        }

        // A rejoin failed for a passing reason: try again later.
        if (!REFUSALS.has(rest)) {
            this.retryRejoin(broadcast, rest);

            return;
        }

        // Refused on a new socket: the Mesh holds nothing for it.
        this.drop(broadcast, rest, false);
    }

    /** Closes every handle: the connection ends for good. */
    public closeAll(
    ): void {
        for (const broadcast of this.joined.values()) {
            broadcast.close();
        }

        this.joined.clear();
    }

    /**
     * The socket closed: no answer will come for the pending requests. Reject
     * them now, so a retry on the new socket sends a new request.
     */
    public rejectPending(
    ): void {
        for (const key of [...this.pending.keys()]) {
            this.settle(key, (request) => request.reject(new Error('Disconnected')));
        }
    }

    /** `{name}:{live|offline|deleted}` */
    public onState(
        message: string,
    ): void {
        const [name = '', state] = message.split(':');
        const broadcast: FluxBroadcast | undefined = this.joined.get(name as TBroadcastName);

        if (!broadcast) {
            return;
        }

        if (state === 'deleted') {
            this.joined.delete(broadcast.name);
            // The Mesh keeps the membership until a leave or a disconnect.
            this.request(BROADCAST_LEAVE, name).catch(() => undefined);
            broadcast.close();
            broadcast.emit('deleted', undefined);

            return;
        }

        if (isBroadcastState(state)) {
            broadcast.updateState(state);
        }
    }

    /** A join on the same socket, for a new Relay ticket. */
    private async refreshAccess(
        broadcast: FluxBroadcast,
    ): Promise<IRelayAccess | undefined> {
        try {
            return parseJoinAnswer(await this.request(BROADCAST_JOIN, broadcast.name)).access;
        } catch (error) {
            const reason: string = error instanceof Error ? error.message : '';

            if (REFUSALS.has(reason) && (this.joined.get(broadcast.name) === broadcast)) {
                // The socket keeps its earlier membership on the Mesh: leave it.
                this.drop(broadcast, reason, true);
            }

            throw error;
        }
    }

    /**
     * The handle can no longer get state changes, so it is dropped: a later
     * join asks the Mesh again.
     */
    private drop(
        broadcast: FluxBroadcast,
        reason: string,
        leaveOnMesh: boolean,
    ): void {
        PicoLogger.error(`Broadcast '${broadcast.name}' was refused: ${reason}`, 'broadcast');
        this.joined.delete(broadcast.name);
        broadcast.close();

        if (leaveOnMesh) {
            this.request(BROADCAST_LEAVE, broadcast.name).catch(() => undefined);
        }

        if (reason === 'Broadcast not found') {
            broadcast.emit('deleted', undefined);
        } else {
            broadcast.emit('removed', reason);
        }
    }

    private retryRejoin(
        broadcast: FluxBroadcast,
        reason: string,
    ): void {
        const delayMs: number = this.rejoinDelays.get(broadcast.name) ?? MIN_REJOIN_DELAY_MS;

        this.rejoinDelays.set(broadcast.name, Math.min(delayMs * 2, MAX_REJOIN_DELAY_MS));
        PicoLogger.warn(`Could not join Broadcast '${broadcast.name}' again (${reason}): trying again in ${delayMs} ms`, 'broadcast');

        setTimeout(
            () => {
                // Not when the app left, or a reconnect rejoins anyway.
                if (this.joined.get(broadcast.name) === broadcast) {
                    this._send()?.(`${BROADCAST_JOIN}:${broadcast.name}`);
                }
            },
            delayMs,
        );
    }

    private settle(
        key: string,
        settle: (request: IPendingRequest) => void,
    ): boolean {
        const request: IPendingRequest | undefined = this.pending.get(key);

        if (!request) {
            return false;
        }

        this.pending.delete(key);
        settle(request);

        return true;
    }
}
