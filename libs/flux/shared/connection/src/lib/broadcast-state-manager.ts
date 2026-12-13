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
import { FluxBroadcast } from './flux-broadcast.class';

type TSend = (message: string) => void;

interface IPendingRequest {
    readonly promise: Promise<string>;
    resolve(suffix: string): void;
    reject(error: Error): void;
}

// Longer than the Mesh's 5 s RPC timeout to the Authority, so its answer wins.
const REQUEST_TIMEOUT_MS: number = 7_000;

const isBroadcastState = (state: string | undefined): state is TBroadcastState => (state === 'live') || (state === 'offline');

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

    /** `send` reads the current socket each time: it changes on a reconnect. */
    constructor(
        private readonly _send: () => TSend | undefined,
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
        const [role, state] = (await this.request(BROADCAST_JOIN, name)).split(':');

        if (!isBroadcastRole(role) || !isBroadcastState(state)) {
            throw new Error(`Unexpected join answer for Broadcast '${name}'`);
        }

        const broadcast: FluxBroadcast = new FluxBroadcast(
            name as TBroadcastName,
            role,
            state,
            () => this.leave(name),
        );

        this.joined.set(broadcast.name, broadcast);

        return broadcast;
    }

    public async leave(
        name: string,
    ): Promise<void> {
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
        const state: string | undefined = rest.split(':')[1];
        if (isBroadcastState(state)) {
            broadcast.updateState(state);
        }
    }

    /** `{op}:{name}:{reason}` */
    public onError(
        answer: string,
    ): void {
        const { key, name, rest } = splitAnswer(answer);

        if (this.settle(key, (request) => request.reject(new Error(rest)))) {
            return;
        }

        // A rejoin failed. The handle can no longer get state changes, so it is
        // dropped: a later join asks the Mesh again.
        const broadcast: FluxBroadcast | undefined = this.joined.get(name as TBroadcastName);

        if (!broadcast || (key !== `${BROADCAST_JOIN}:${name}`)) {
            return;
        }

        PicoLogger.error(`Could not join Broadcast '${name}' again: ${rest}`, 'broadcast');
        this.joined.delete(broadcast.name);

        if (rest === 'Broadcast not found') {
            broadcast.emit('deleted', undefined);
        } else {
            broadcast.emit('removed', rest);
        }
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
            broadcast.emit('deleted', undefined);

            return;
        }

        if (isBroadcastState(state)) {
            broadcast.updateState(state);
        }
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
