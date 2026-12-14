/**
 * A connected channel.
 */

import type {
    TChannelName,
} from '@flux/shared/types';
import type {
    TMessageCallback,
} from '@flux/shared/ws';
import type {
    FluxWebSocketConnection,
} from './flux-ws-connection';

export class FluxNetworkChannel {

    private readonly revokedListeners: Set<() => void> = new Set();

    constructor(
        private readonly _channelName: TChannelName,
        private readonly _fluxWebSocketConnection: FluxWebSocketConnection,
    ) {}

    /**
     * Broadcasts a message to the channel.
     */
    public publish<T>(
        message: string | T,
    ): void {
        this._fluxWebSocketConnection
            .publish(
                this._channelName,
                message,
            );
    }

    /**
     * The Authority removed this Agent from the channel. The handle gets no
     * more messages, and the SDK does not join the channel again after a
     * reconnect. Join again to ask the Authority again.
     */
    public onRevoked(
        fn: () => void,
    ): void {
        this.revokedListeners.add(fn);
    }

    /** @internal Called by the connection when the Mesh revokes the channel. */
    public revoke(): void {
        for (const fn of this.revokedListeners) {
            fn();
        }
    }

    /**
     * Listen to messages on this channel.
     */
    public onPublish<T>(
        fn: (message: T) => void,
    ): void {
        this._fluxWebSocketConnection
            .onPublish(
                this._channelName,
                // The transport types payloads as `string` (TMessageCallback), but
                // `o:`-prefixed messages are JSON-parsed before delivery, so the
                // callback actually receives `T`. Bridge the two deliberately.
                fn as unknown as TMessageCallback,
            );
    }

}