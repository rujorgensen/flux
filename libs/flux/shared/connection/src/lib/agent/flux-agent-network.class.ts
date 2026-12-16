/**
 * This is the class exposed to the user. It represents an agent connection to the network.
 */
import {
	type TChannelName,
	type TAgentOwnUId,
	type TCacheKeyName,
	validateChannelNameOrThrow,
} from '@flux/shared/types';
import type {
	FluxWebSocketConnection,
} from '../flux-ws-connection';
import {
	FluxRemoteClient,
} from '../../../../../../../packages/flux/agent/src/lib/flux-remote-client.class';
import { ICEConnection } from '../../../../../../../packages/flux/agent/src/lib/connector/low-level-com/web-rtc/ice-connection';
import type { TRTCState } from '@flux/shared/utils';
import type {
	FluxWebSocketClientConnection,
} from '@flux/shared/ws';
import type {
	FluxNetworkChannel,
} from '../flux-network-channel.class';
import type {
	FluxBroadcast,
} from '../flux-broadcast.class';
import type {
	ILiveCacheContract,
} from '../live-cache-contract';
import type {
	FluxCacheSubscriber,
} from '../flux-cache-subscriber.class';
import type {
	FluxCacheWriter,
} from '../flux-cache-writer.class';
import type {
	FluxSynchronizedList,
	FluxSynchronizedObject,
} from '../flux-synchronized-collection.class';
import type {
	ISynchronizedCollectionContract,
} from '../synchronized-collection-contract';

export class FluxAgentNetworkConnection {

	private readonly iceConnection: ICEConnection | undefined;
	private readonly connectedChannelSet: Set<TChannelName> = new Set();

	constructor(
		private readonly _fluxWebSocketConnection: FluxWebSocketConnection,
		private readonly _fluxWebSocketClientConnection: FluxWebSocketClientConnection,
		private readonly _webRTCStateChange: (state: TRTCState) => void,
		private readonly _onDirectMessage: (message: string) => void,
	) {
		if (typeof RTCPeerConnection !== 'undefined') {
			this.iceConnection = new ICEConnection(
				this._fluxWebSocketClientConnection,
				this._webRTCStateChange,
				this._onDirectMessage,
			);
			console.log(`RTCPeerConnection is available`);
		} else {
			console.warn('❗WebRTC is not available in this environment.');
		}
	}

	/**
	 * Joins a channel on the network.
	 */
	public async joinChannel(
		channelName: string,
	): Promise<FluxNetworkChannel> {
		console.log(`Joining channel "${channelName}"`);

		if (!validateChannelNameOrThrow(channelName)) {
			throw new Error('This will not actually be thrown');
		}

		const fluxNetworkChannel: FluxNetworkChannel = await this._fluxWebSocketConnection
			.joinChannel(
				channelName,
			);

		this.connectedChannelSet.add(channelName);

		return fluxNetworkChannel;
	}

	/**
	 * Leaves a channel on the network.
	 */
	public async leaveChannel(
		channelName: string,
	): Promise<void> {
		console.log(`Leaving channel "${channelName}"`);

		if (!validateChannelNameOrThrow(channelName)) {
			throw new Error('This will not actually be thrown');
		}

		await this._fluxWebSocketConnection
			.leaveChannel(
				channelName,
			);

		this.connectedChannelSet.delete(channelName);
	}

	/**
	 * Joins a Broadcast (ADR-0006). The Authority decides the role: the
	 * Broadcaster seat or receive rights. Rejects if the Broadcast does not
	 * exist, the Authority refuses, or another Agent holds the seat.
	 */
	public joinBroadcast(
		broadcastName: string,
	): Promise<FluxBroadcast> {
		return this._fluxWebSocketConnection.joinBroadcast(broadcastName);
	}

	/**
	 * Opens a Cache Subscriber (ADR-0007). Its `value` stream answers with
	 * the stored value at once, then pushes every change; `undefined` means
	 * the key is absent or deleted. The Authority's `authorizeCacheSubscriber`
	 * decides when it opens; the promise rejects with `not-authorized` when it refuses.
	 */
	public cacheSubscriber<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxCacheSubscriber<TValue>> {
		return this._fluxWebSocketConnection.cacheSubscriber(contract);
	}

	/**
	 * Opens a Synchronized List (ADR-0008): one handle reads the list as a stream
	 * and writes with push, insertAt, updateAt and removeAt. The Authority's
	 * `authorizeCollection` decides when it opens.
	 */
	public synchronizedList<TElement>(
		contract: ISynchronizedCollectionContract<'list', TElement>,
	): Promise<FluxSynchronizedList<TElement>> {
		return this._fluxWebSocketConnection.synchronizedList(contract);
	}

	/** Opens a Synchronized Object (ADR-0008): set and delete named properties. */
	public synchronizedObject<TElement>(
		contract: ISynchronizedCollectionContract<'object', TElement>,
	): Promise<FluxSynchronizedObject<TElement>> {
		return this._fluxWebSocketConnection.synchronizedObject(contract);
	}

	/**
	 * Opens a Cache Writer (ADR-0007): `set` and `delete`. The Authority's
	 * `authorizeCacheWriter` decides when it opens; the promise rejects with
	 * `not-authorized` when it refuses.
	 */
	public cacheWriter<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxCacheWriter<TValue>> {
		return this._fluxWebSocketConnection.cacheWriter(contract);
	}

	/**
	 * Connects to a remote agent.
	 */
	public connectToAgent(
		clientId: string,
	): FluxRemoteClient {
		void this._fluxWebSocketConnection.connectToAgent(clientId as TAgentOwnUId);

		return new FluxRemoteClient(this.iceConnection as ICEConnection);
	}

	/**
	 * Returns a list of channels the agent is currently subscribed to.
	 */
	public readConnectedChannels(

	): string[] {
		return [...this.connectedChannelSet];
	}

}
