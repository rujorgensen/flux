import type { TAddress, TAgentOwnUId, TBroadcastName, TBroadcastRole, TChannelName, TClientId, TNetworkId_S } from '@flux/shared/types';
import type { TFluxClientUID } from '@flux/shared/utils';
import type { WebRTCClient } from './_classes/web-rtc-client-interface.class';
import type { RPCClient } from '@flux/shared/ws';
import type { IMessageBudget } from './protection/mesh-limits.class';

export type TConnectedClientSocket = Bun.ServerWebSocket<{
	ip: Bun.SocketAddress | null;
	// What the limits count this client under; undefined when the real IP is unknown.
	clientKey: string | undefined;
	messageBudget: IMessageBudget;
	id: TClientId;
	uid?: TAgentOwnUId;
	address: TAddress;
	networkId: TNetworkId_S;
	isAuthority?: boolean;
	rtcClient?: WebRTCClient;
	claim?: string;
	rpcClient: RPCClient<'channel'>;
	channelNames: Set<TChannelName>;
	// The Broadcasts this socket has joined, and the role the Authority granted.
	broadcasts: Map<TBroadcastName, TBroadcastRole>;
	// The default Media Relay URL for this client: `/relay/` on the host it
	// connected to, so it passes the same proxy (ADR-0006).
	relayUrl: string;
	// Per-connection Channel sequence number; with the Client ID it names a frame for dedupe (ADR-0005).
	sequence: number;
	machineUID?: TFluxClientUID;
	// Wakes a sender that waits for the socket's buffer to empty (a paged collection snapshot).
	drained?: () => void;

	// The amount of data sent
	throughput: {
		bytes: number;
		packets: number;
	};
}>;
