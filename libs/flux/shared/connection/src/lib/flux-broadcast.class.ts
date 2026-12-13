/**
 * A joined Broadcast (ADR-0006). The Frames go through the Media Relay; this
 * handle carries the role and the live / offline state.
 */
import type {
    TBroadcastName,
    TBroadcastRole,
    TBroadcastState,
} from '@flux/shared/types';
import { EventEmitter } from '@flux/shared/utils';

export class FluxBroadcast extends EventEmitter<{
    // The Broadcaster went live or offline.
    state: TBroadcastState;
    // The Authority deleted the Broadcast. The handle is dead after this.
    deleted: undefined;
    // The join after a reconnect failed, with the Mesh's reason (for example
    // 'Not authorized'). The handle is dead after this; join again for a new one.
    removed: string;
}> {

    constructor(
        public readonly name: TBroadcastName,
        public readonly role: TBroadcastRole,
        private _state: TBroadcastState,
        private readonly _leave: () => Promise<void>,
    ) {
        super();
    }

    /** `live` while an Agent holds the Broadcaster seat. */
    public get state(): TBroadcastState {
        return this._state;
    }

    /** Leaves the Broadcast. A Broadcaster gives up the seat. */
    public leave(): Promise<void> {
        return this._leave();
    }

    /** @internal Emits `state` only on a change. */
    public updateState(
        state: TBroadcastState,
    ): void {
        if (state === this._state) {
            return;
        }

        this._state = state;
        this.emit('state', state);
    }
}
