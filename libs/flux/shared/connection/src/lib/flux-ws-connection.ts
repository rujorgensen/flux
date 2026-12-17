/**
 * A WS connection to Flux, no validation yet.
 */

import {
	type TChannelName,
	type TAgentOwnUId,
	type TAuthorizeCallback,
	type TAddress,
	CONNECT_TO_CLIENT,
	RPC_REQUEST,
	RPC_RESPONSE,
	NETWORK_CHANNEL_PUBLISH,
	validateChannelNameOrThrow,
	ON_NETWORK_CHANNEL_PUBLISH,
	SUBSCRIBED_NETWORK_CHANNEL_NAME,
	AUTHORITY_CHANNEL_SUBSCRIBE,
	AUTHORITY_AGENT_SUBSCRIBE,
	AUTHORITY_REVOKE_CHANNEL,
	CHANNEL_REVOKED,
	AUTHORITY_DISCONNECT_AGENT,
	ERROR,
	isAddress,
	type TBroadcastName,
	type TBroadcastRole,
	type TCacheKeyName,
	type TCacheSubscriberAuthCallback,
	type TCacheWriterAuthCallback,
	type TCollectionAuthCallback,
	type TFluxWebSocketClientMessage,
	BROADCAST_CREATE,
	BROADCAST_DELETE,
	BROADCAST_LIST,
	BROADCAST_LIST_ALL,
	type IBroadcastListEntry,
	BROADCAST_ERROR,
	BROADCAST_OK,
	BROADCAST_STATE,
	CACHE_CURRENT,
	CACHE_UPDATE,
	CACHE_GONE,
	CACHE_WRITER_OK,
	CACHE_ERROR,
	COLLECTION_ERROR,
	COLLECTION_HASH,
	COLLECTION_OP,
	COLLECTION_SNAPSHOT,
} from '@flux/shared/types';
import {
	type RPCRequest,
	type RPCResponse,
	type TMessageCallback,
	FluxWebSocketClientConnection,
} from '@flux/shared/ws';
import { FluxAgentNetworkConnection } from './agent/flux-agent-network.class';
import type { TChannnelAuthCallback } from '../../../../../../packages/flux/agent/src/lib/channel/channel.type';
import type { StateManager } from '@flux/shared/utils';
import { FluxNetworkChannel } from './flux-network-channel.class';
import { PicoLogger } from '@utils/pico-logger';
import { RECONNECTION_DELAY_ON_KICK_MS } from '../../../ws/src/lib/ws-client';
import { ChannelStateManager } from './channel-state-manager';
import { MessageCipher, SEALED_PREFIX } from './message-cipher';
import { BroadcastStateManager } from './broadcast-state-manager';
import { LiveCacheStateManager } from './live-cache-state-manager';
import type { ILiveCacheContract } from './live-cache-contract';
import type { FluxCacheSubscriber } from './flux-cache-subscriber.class';
import type { FluxCacheWriter } from './flux-cache-writer.class';
import { CollectionStateManager } from './collection-state-manager';
import type { FluxSynchronizedList, FluxSynchronizedObject } from './flux-synchronized-collection.class';
import type { ISynchronizedCollectionContract } from './synchronized-collection-contract';
import type { FluxBroadcast } from './flux-broadcast.class';

/**
 * Decides which role an Agent gets on a Broadcast (ADR-0006), or `false` to refuse.
 */
export type TBroadcastAuthCallback<T> = (
	broadcastName: TBroadcastName,
	identification: T,
) => Promise<TBroadcastRole | false>;

// Breathing room before signing on again, so a mesh that is restarting is not hit
// the instant it drops the socket. The sign-on itself retries with backoff from there.
const RECONNECT_DELAY_MS: number = 2_000;

// Ceiling for the sign-on retry backoff. Matches the inner connect loop's
// ceiling: a down mesh must not be hit twice a second by every survivor.
const MAX_SIGN_ON_RETRY_DELAY_MS: number = 30_000;

interface IOptions {
	domain: string; // Override the domain for self hosted Flux instances. Should include protocol, e.g. "https://my-flux-instance.com"
	secretKey?: string; // For encrypting/decrypting packages. Not known to Flux.
	retries?: number; // Number of times to retry a failed message
}

/**
 * Creates a WebSocket connection to the Flux platform.
 */
export const createWSConnection = (
	id: string,
	ticket: string,
	stateManager: StateManager,
	onReconnectCallback: () => void,
	options: {
		domain: string;
		secretKey?: string; // For encrypting/decrypting packages. Not known to Flux.
		retries?: number; // Number of times to retry a failed message
	},
): FluxWebSocketConnection => {
	return new FluxWebSocketConnection(
		id,
		onReconnectCallback,
		stateManager,
		ticket,
		{
			domain: options.domain,
			secretKey: options.secretKey,
			retries: options.retries,
		},
	);
};

export class FluxWebSocketConnection {

	// ****************************************************************************
	// *** State
	// ****************************************************************************

	// Mutable: a re-sign-on builds a fresh socket — the ticket is baked into its
	// URL — but keeps this connection object, so every handle and listener
	// registered against it survives (#536).
	private socket: FluxWebSocketClientConnection;
	private readonly callbacks: Set<TMessageCallback> = new Set();

	private readonly channelCallbacks: Map<TChannelName, Set<TMessageCallback>> = new Map();

	// Handles messages before the rest of the logic. Will not continue if there are interceptors.
	private readonly packageTypeInterceptorCallbacks: Map<string, Set<TMessageCallback>> = new Map();

	private webSocketClient: FluxWebSocketClientConnection | undefined;
	private connectPromise: Promise<FluxWebSocketClientConnection> | undefined;
	private connectPromiseResolver: ((socket: FluxWebSocketClientConnection) => void) | undefined;

	private readonly channelStateManager: ChannelStateManager = new ChannelStateManager();
	private readonly broadcastStateManager: BroadcastStateManager;
	private readonly liveCacheStateManager: LiveCacheStateManager;
	private readonly collectionStateManager: CollectionStateManager;
	// With a `secretKey`, Channel Message payloads are encrypted end to end.
	private readonly messageCipher: MessageCipher | undefined;
	// Encryption and decryption are async: chain them so Messages keep their order.
	private sendChain: Promise<void> = Promise.resolve();
	private receiveChain: Promise<void> = Promise.resolve();

	// Whether the authority-side channel-change subscription was requested. The
	// mesh ties it to the socket, so a re-signed-on connection has to ask again.
	private subscribedToChannelChanges: boolean = false;
	// The same for the Agent events of the network (#555).
	private subscribedToAgentEvents: boolean = false;

	// ****************************************************************************
	// *** Reused socket callbacks
	// ****************************************************************************

	private readonly readyInterceptor: TMessageCallback = (
	) => {
		this.resolveConnectedSocket();
	};
	private readonly socketMessageHandler: TMessageCallback = this.handleMessage.bind(this);
	private readonly socketCloseHandler = (reason?: 'kicked'): void => this.handleSocketClose(reason);
	private readonly socketConnectFailedHandler = (
	): void => this.handleSocketConnectFailed();
	private readonly socketConnectingHandler = (retryAttempt: number): void => this.handleSocketConnecting(retryAttempt);
	private readonly socketErrorHandler = (error: Error): void => this.handleSocketError(error);

	constructor(
		private readonly fluxInstanceId: string,
		private readonly onReconnectCallback: () => void,
		private readonly stateManager: StateManager,
		private readonly token: string,
		private readonly options: IOptions,
	) {
		this.options = {
			domain: this.options.domain,
			secretKey: this.options.secretKey,
			retries: this.options.retries ?? 10_000,
		};

		this.broadcastStateManager = new BroadcastStateManager(
			() => {
				const webSocketClient: FluxWebSocketClientConnection | undefined = this.webSocketClient;

				// The manager builds `{op}:{name}` only from a checked Broadcast name.
				return webSocketClient && ((message: string): void => webSocketClient.send(message as TFluxWebSocketClientMessage));
			},
			this.options.secretKey,
		);
		this.messageCipher = this.options.secretKey ? new MessageCipher(this.options.secretKey) : undefined;
		const currentSend = (
		): ((message: string) => void) | undefined => {
			const webSocketClient: FluxWebSocketClientConnection | undefined = this.webSocketClient;

			return webSocketClient && ((message: string): void => webSocketClient.send(message as TFluxWebSocketClientMessage));
		};
		this.liveCacheStateManager = new LiveCacheStateManager(currentSend);
		this.collectionStateManager = new CollectionStateManager(currentSend);

		this.socket = this.createSocket(this.token);

		this.interceptPackageTypeMessages('isReady', this.readyInterceptor);
		this.interceptPackageTypeMessages(CHANNEL_REVOKED, (channelName: string): void => this.channelStateManager.revoke(channelName as TChannelName));
	}

	/**
	 * Builds the low-level socket. The URL embeds the single-use, expiring
	 * ticket, so every sign-on — the first one and every one after a drop —
	 * needs its own socket. `reconnect()` swaps the fresh one in.
	 */
	private createSocket(
		ticket: string,
	): FluxWebSocketClientConnection {
		const url = new URL(this.options.domain);

		url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
		url.searchParams.set('token', ticket);

		return new FluxWebSocketClientConnection(
			{
				url: url.toString(),
				// The URL carries a mesh-issued ticket that expires (15 minutes)
				// long before this connection does. Re-dialling it is pointless —
				// the mesh answers 'jwt expired' every time — so coming back is
				// `onReconnectCallback`'s job: it signs on again from scratch.
				autoReconnect: false,
				retries: this.options.retries,
			},
		);
	}

	/**
	 * Intercepts messages of a given package type.
	 */
	public interceptPackageTypeMessages(
		packageType: string,
		fn: TMessageCallback,
	): void {
		const existingInterceptors: Set<TMessageCallback> | undefined = this.packageTypeInterceptorCallbacks.get(packageType);

		if (existingInterceptors) {
			existingInterceptors.add(fn);
		} else {
			this.packageTypeInterceptorCallbacks.set(packageType, new Set([fn]));
		}
	}

	/**
	 * Removes a package type interceptor.
	 */
	public removePackageTypeInterceptor(
		packageType: string,
		fn: TMessageCallback,
	): void {
		const existingInterceptors: Set<TMessageCallback> | undefined = this.packageTypeInterceptorCallbacks.get(packageType);

		if (existingInterceptors) {
			existingInterceptors.delete(fn);
		} else {
			console.warn(`No interceptors found for package type "${packageType}"`);
		}

		if (existingInterceptors && (existingInterceptors.size === 0)) {
			this.packageTypeInterceptorCallbacks.delete(packageType);
		}
	}

	/**
	 * Connect to the Flux platform.
	 */
	public async connect(

	): Promise<FluxWebSocketClientConnection> {
		if (this.webSocketClient) {
			return Promise.resolve(this.webSocketClient);
		}

		if (this.connectPromise) {
			return this.connectPromise;
		}

		this.connectPromise = new Promise((resolve) => {
			this.connectPromiseResolver = resolve;
		});

		this.socket.clearEventSubscribers();

		this.socket
			.on('message', this.socketMessageHandler)
			.on('close', this.socketCloseHandler)
			.on('connect-failed', this.socketConnectFailedHandler)
			.on('connecting', this.socketConnectingHandler)
			.on('error', this.socketErrorHandler);

		// * The first attempt rejects if the mesh is unreachable. `connectPromise`
		// resolves only once a socket actually opens, so this rejection has no
		// caller to reach — unhandled, it terminates the process under Bun. Route it
		// to the same handler as later failures and let the socket's own retry loop
		// keep working towards an open connection.
		this.socket
			.connect()
			.catch(this.socketErrorHandler);

		return this.connectPromise;
	}

	/**
	 * Signs on again with a fresh ticket, keeping this connection object — and
	 * with it every channel handle and listener registered before the drop.
	 *
	 * A sign-on used to build a whole new connection, whose empty channel state
	 * left the old handles pointing at a dead socket: `publish()` was a silent
	 * no-op and `onPublish` listeners never fired again (#536).
	 *
	 * Only swaps the socket in; the caller's next `connect()` dials it.
	 */
	public reconnect(
		ticket: string,
	): void {
		// Detach the old socket's handlers while discarding it: one closed by
		// `handleSocketClose` must not re-enter the close path, and a still-live
		// one (a manual second sign-on) must close silently rather than start a
		// second sign-on of its own.
		this.socket.close();

		this.webSocketClient = undefined;
		this.connectPromise = undefined;
		this.connectPromiseResolver = undefined;

		this.socket = this.createSocket(ticket);
	}

	/**
	 * Disconnects from the Flux platform.
	 */
	public disconnect(

	): void {
		this.connectPromiseResolver = undefined;
		this.connectPromise = undefined;
		// Also the Relay sockets and their reconnect timers.
		this.broadcastStateManager.closeAll();
		this.socket.close();
		this.webSocketClient = undefined;
		this.stateManager.emitNetworkState('disconnected');
	}

	/**
	 * Registers an authority to the network.
	 */
	public async registerAuthority<T, M>(
		authorizeAgentConnection: TAuthorizeCallback<T>,
		authorizeChannelAccess: TChannnelAuthCallback<M>,
		authorizeBroadcastAccess?: TBroadcastAuthCallback<M>,
		authorizeCacheSubscriber?: TCacheSubscriberAuthCallback<M>,
		authorizeCacheWriter?: TCacheWriterAuthCallback<M>,
		authorizeCollection?: TCollectionAuthCallback<M>,
	): Promise<void> {
		const webSocketClient: FluxWebSocketClientConnection = await this.connect();

		// * 1 Register function for handling authorization
		webSocketClient
			.registerMethod('authorizeAgentConnection', (messageWithType: string) => {
				const dataType: string | undefined = messageWithType.split(':')[0];

				const message: string = messageWithType.substring(messageWithType.indexOf(':') + 1);

				return authorizeAgentConnection((dataType === 'json') ? JSON.parse(message) : message as T);
			});

		// * 2 Register function for authorizing a channel
		webSocketClient
			.registerMethod('authorizeChannelAccess', authorizeChannelAccess);

		// * 3 Register function for authorizing a Broadcast. Without a callback, every Agent is refused.
		webSocketClient
			.registerMethod('authorizeBroadcastAccess', authorizeBroadcastAccess ?? ((): Promise<false> => Promise.resolve(false)));

		// * 4 Register functions for authorizing a Live Cache subscriber and writer.
		// Without a callback, every subscriber or writer is refused (ADR-0007).
		webSocketClient
			.registerMethod('authorizeCacheSubscriber', authorizeCacheSubscriber ?? ((): Promise<false> => Promise.resolve(false)));
		webSocketClient
			.registerMethod('authorizeCacheWriter', authorizeCacheWriter ?? ((): Promise<false> => Promise.resolve(false)));

		// * 5 Register function for authorizing a synchronized collection. Without a
		// callback, every open is refused, like the Live Cache (ADR-0008).
		webSocketClient
			.registerMethod('authorizeCollection', authorizeCollection ?? ((): Promise<false> => Promise.resolve(false)));

		// TODO: WAIT FOR CONNECTION TO BE ACCEPTED
		return Promise.resolve(void 0);
	}

	/**
	 * Connects to a network.
	 */
	public async connectToNetwork(
	): Promise<FluxAgentNetworkConnection> {
		const webSocketClient: FluxWebSocketClientConnection = await this.connect();

		return Promise.resolve(
			new FluxAgentNetworkConnection(
				this,
				webSocketClient,
				this.stateManager.emitWebRTCState.bind(this.stateManager),
				this.stateManager.emitDirectMessage.bind(this.stateManager),
			),
		);
	}

	/**
	 * Join a channel.
	 */
	public async joinChannel(
		channelName: TChannelName,
	): Promise<FluxNetworkChannel> {
		return this.channelStateManager
			.joinChannel(
				channelName,
				this,
				this.webSocketClient,
			);
	}

	/**
	 * Leave a channel.
	 */
	public async leaveChannel(
		channelName: TChannelName,
	): Promise<void> {
		return this.channelStateManager
			.leaveChannel(
				channelName,
				this,
				this.webSocketClient,
			);
	}

	/**
	 * Joins a Broadcast with the role the Authority grants.
	 */
	public joinBroadcast(
		broadcastName: string,
	): Promise<FluxBroadcast> {
		return this.broadcastStateManager.join(broadcastName);
	}

	/**
	 * Opens a Cache Subscriber (ADR-0007): the handle answers with the stored
	 * value at once, then pushes every change. The contract holds the key and
	 * the schema. The Authority approves it (`authorizeCacheSubscriber`), and
	 * the promise rejects with `not-authorized` when it refuses.
	 */
	public cacheSubscriber<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxCacheSubscriber<TValue>> {
		return this.liveCacheStateManager.subscribe(contract);
	}

	/**
	 * Opens a Cache Writer (ADR-0007): resolves when the Authority approves
	 * (`authorizeCacheWriter`), and rejects with `not-authorized` when it
	 * refuses.
	 */
	public cacheWriter<TValue>(
		contract: ILiveCacheContract<TCacheKeyName, TValue>,
	): Promise<FluxCacheWriter<TValue>> {
		return this.liveCacheStateManager.openWriter(contract);
	}

	/**
	 * Opens a Synchronized List (ADR-0008): resolves with the handle when the
	 * snapshot arrives, and rejects with `not-authorized` when the Authority
	 * refuses (`authorizeCollection`). A second call gets the same handle.
	 */
	public synchronizedList<TElement>(
		contract: ISynchronizedCollectionContract<'list', TElement>,
	): Promise<FluxSynchronizedList<TElement>> {
		return this.collectionStateManager.open(contract) as Promise<FluxSynchronizedList<TElement>>;
	}

	/** Opens a Synchronized Object (ADR-0008), like `synchronizedList`. */
	public synchronizedObject<TElement>(
		contract: ISynchronizedCollectionContract<'object', TElement>,
	): Promise<FluxSynchronizedObject<TElement>> {
		return this.collectionStateManager.open(contract) as Promise<FluxSynchronizedObject<TElement>>;
	}

	/**
	 * Leaves a Broadcast.
	 */
	public leaveBroadcast(
		broadcastName: string,
	): Promise<void> {
		return this.broadcastStateManager.leave(broadcastName);
	}

	/**
	 * Creates a Broadcast. It lives until `deleteBroadcast`, with or without Members. Authority only.
	 */
	public async createBroadcast(
		broadcastName: string,
	): Promise<void> {
		await this.broadcastStateManager.request(BROADCAST_CREATE, broadcastName);
	}

	/**
	 * Deletes a Broadcast. Its Members get `deleted`. Authority only.
	 */
	public async deleteBroadcast(
		broadcastName: string,
	): Promise<void> {
		await this.broadcastStateManager.request(BROADCAST_DELETE, broadcastName);
	}

	/**
	 * The Broadcasts of the network, live or not. Authority only. A Mesh before
	 * 0.0.55 does not answer: the promise rejects with a timeout.
	 */
	public async listBroadcasts(
	): Promise<IBroadcastListEntry[]> {
		return JSON.parse(await this.broadcastStateManager.request(BROADCAST_LIST, BROADCAST_LIST_ALL)) as IBroadcastListEntry[];
	}

	/**
	 * Publishes a message to a channel.
	 */
	public publish<T>(
		channelName: TChannelName,
		message: string | T,
	): void {

		// Every payload is tagged so the receiver can decode unambiguously:
		//   's:' → raw string, 'o:' → JSON. Tagging strings too avoids the
		//   collision where a string literally starting with 'o:' would be
		//   mistaken for JSON on the receiving end. With a `secretKey`, the
		//   tagged payload is sealed as 'e:…'.
		const messageString: string = typeof message === 'string'
			? `s:${message}`
			: `o:${JSON.stringify(message)}`;
		const cipher: MessageCipher | undefined = this.messageCipher;

		if (!cipher) {
			this.sendPublish(channelName, messageString);

			return;
		}

		this.sendChain = this.sendChain
			.then(async (): Promise<void> => this.sendPublish(channelName, await cipher.seal(channelName, messageString)))
			.catch((error: unknown) => console.error(`Could not encrypt a message for channel "${channelName}": ${String(error)}`));
	}

	private sendPublish(
		channelName: TChannelName,
		payload: string,
	): void {
		if (this.webSocketClient) {
			this.webSocketClient.send(`${NETWORK_CHANNEL_PUBLISH}:${channelName}:${payload}`);
		} else {
			console.warn(`Cannot publish to channel "${channelName}": the connection is down. Message dropped.`);
		}
	}

	/**
	 * Adds a callback to the list of callbacks for a given channel topic.
	 */
	public onPublish(
		channelName: TChannelName,
		fn: TMessageCallback,
	): void {
		const existingSubscriber: Set<TMessageCallback> | undefined = this.channelCallbacks.get(channelName);
		if (existingSubscriber) {
			existingSubscriber.add(fn);
		} else {
			const newSubscriber: Set<TMessageCallback> = new Set();
			newSubscriber.add(fn);
			this.channelCallbacks.set(channelName, newSubscriber);
		}
	}

	/**
	 * Sends a connection request to another agent.
	 */
	public async connectToAgent(
		destinationClientId: TAgentOwnUId,
	): Promise<void> {
		if (this.webSocketClient) {
			this.webSocketClient.send(`${CONNECT_TO_CLIENT}:${destinationClientId}`);
		}

		return Promise.resolve();
	}

	/**
	 * Registers a callback to be called when a message is received.
	 */
	public onMessage(
		cb: TMessageCallback,
	): void {
		this.callbacks.add(cb);
	}

	// ****************************************************************************
	// *** For Authorities
	// ****************************************************************************

	/**
	 * Subscribes to the channel changes.
	 */
	public subscribeToChannelChanges(
	): void {
		this.subscribedToChannelChanges = true;

		if (this.webSocketClient) {
			this.webSocketClient.send(AUTHORITY_CHANNEL_SUBSCRIBE);
		} else {
			console.warn('WebSocket client is not connected');
		}
	}

	/**
	 * Authority: asks the Mesh for the Agent events of the network (#555).
	 */
	public subscribeToAgentEvents(
	): void {
		this.subscribedToAgentEvents = true;
		this.webSocketClient?.send(AUTHORITY_AGENT_SUBSCRIBE);
	}

	/**
	 * Authority: removes an Agent of the network from one channel (#555).
	 */
	public revokeChannelAccess(
		id: TAddress,
		channelName: TChannelName,
	): void {
		if (!isAddress(id)) {
			throw new Error(`Invalid agent address: '${String(id)}'`);
		}

		validateChannelNameOrThrow(channelName);

		if (this.webSocketClient) {
			this.webSocketClient.send(`${AUTHORITY_REVOKE_CHANNEL}:${id}:${channelName}`);
		} else {
			console.warn('WebSocket client is not connected');
		}
	}

	/**
	 * Disconnects an agent from the network.
	 */
	public disconnectAgent(
		id: TAddress,
	): void {
		if (!isAddress(id)) {
			throw new Error(`Invalid agent address: '${String(id)}'`);
		}

		if (this.webSocketClient) {
			this.webSocketClient.send(`${AUTHORITY_DISCONNECT_AGENT}:${id}`);
		} else {
			console.warn('WebSocket client is not connected');
		}
	}

	// ****************************************************************************
	// *** Internal Helpers
	// ****************************************************************************

	private resolveConnectedSocket(
	): void {
		this.stateManager.emitNetworkState('connected');
		this.webSocketClient = this.socket;

		// The mesh ties channel membership to the socket, so a re-signed-on
		// socket starts with no channels joined. Re-subscribe every channel
		// joined before the drop — the handles, listeners and use counts live
		// on this object and survive untouched (#536). On a first connect
		// there is nothing to re-subscribe.
		this.channelStateManager.resubscribeJoinedChannels(this.socket);
		this.broadcastStateManager.rejoin();
		this.liveCacheStateManager.rejoin();
		this.collectionStateManager.rejoin();

		// Same for the authority-side channel-change subscription.
		if (this.subscribedToChannelChanges) {
			this.socket.send(AUTHORITY_CHANNEL_SUBSCRIBE);
		}

		if (this.subscribedToAgentEvents) {
			this.socket.send(AUTHORITY_AGENT_SUBSCRIBE);
		}

		const connectPromiseResolver = this.connectPromiseResolver;

		this.connectPromiseResolver = undefined;
		this.connectPromise = undefined;
		connectPromiseResolver?.(this.socket);
	}

	private handleSocketClose(
		reason?: 'kicked',
	): void {
		this.webSocketClient = undefined;
		this.broadcastStateManager.rejectPending();
		this.liveCacheStateManager.rejectPending();
		this.collectionStateManager.rejectPending();

		PicoLogger.log(
			reason === 'kicked'
				? `🔌🔴 Kicked, delaying reconnect ${RECONNECTION_DELAY_ON_KICK_MS / 60_000} minutes`
				: '🔌🔴 Disconnected',
			this.fluxInstanceId,
		);

		this.stateManager.emitNetworkState(reason === 'kicked' ? 'kicked' : 'disconnected');

		this.scheduleSignOn(reason === 'kicked' ? RECONNECTION_DELAY_ON_KICK_MS : RECONNECT_DELAY_MS);
	}

	/**
	 * A socket that died before it ever opened. It emits no 'close' — there was no
	 * open connection to lose — and the low-level client does not re-dial it, since
	 * the ticket in its URL is single-use and expiring. Signing on again is the only
	 * way back, and nothing else will start it: before this, a socket that failed
	 * this way left the Authority up, silent and unregistered, until a human
	 * restarted the process (#508).
	 */
	private handleSocketConnectFailed(
	): void {
		this.webSocketClient = undefined;
		this.broadcastStateManager.rejectPending();
		this.liveCacheStateManager.rejectPending();
		this.collectionStateManager.rejectPending();

		// Nothing can resolve the pending `connect()` any more — drop it, so a later
		// call dials a fresh socket instead of awaiting a promise no one will settle.
		this.connectPromiseResolver = undefined;
		this.connectPromise = undefined;

		PicoLogger.log('🔌🔴 The connection failed before it was established', this.fluxInstanceId);

		this.stateManager.emitNetworkState('disconnected');

		this.scheduleSignOn(RECONNECT_DELAY_MS);
	}

	/**
	 * Signs on again from scratch: new handshake, new ticket, new connection.
	 * Driven by the disconnect, not by a successful reconnect — with an expired
	 * ticket there is no successful reconnect to hang this off.
	 *
	 * `disconnect()` does not reach here: it clears the socket's event subscribers,
	 * so nothing is emitted and nothing signs on again.
	 */
	private scheduleSignOn(
		delayMs: number,
	): void {
		setTimeout(
			() => {
				Promise
					.resolve(this.onReconnectCallback())
					.catch((error: unknown) => {
						// Owned by a timer, so an unhandled rejection here would
						// take the process down (see #493).
						PicoLogger.error(
							`Failed to sign on again: ${error instanceof Error ? error.message : String(error)}`,
							this.fluxInstanceId,
						);

						// Offline is a phase, not a destination: a failed
						// attempt schedules the next one with capped backoff,
						// forever. Without this the one shot per disconnect
						// was the client's last — a laptop waking before its
						// network, or a mesh outage outlasting the inner
						// retry budget, left it permanently offline (#516).
						this.scheduleSignOn(Math.min(delayMs * 2, MAX_SIGN_ON_RETRY_DELAY_MS));
					});
			},
			delayMs,
		);
	}

	private handleSocketConnecting(
		retryAttempt: number,
	): void {
		this.stateManager.emitNetworkState('connecting');

		if (retryAttempt > 0) {
			PicoLogger.log(`🔄 Connecting attempt: #${retryAttempt} of ${this.options.retries ?? 'none'}`, this.fluxInstanceId);
		} else {
			PicoLogger.log(`🔄 Connecting: ${this.fluxInstanceId}`);
		}
	}

	private handleSocketError(
		error: Error,
	): void {
		PicoLogger.log(`❌ Error: "${error.message}".`, this.fluxInstanceId);
	}

	/**
	 * Handles incoming WebSocket messages.
	 */
	private handleMessage(
		message_: string,
	): void {
		for (const cb of this.callbacks) {
			cb(message_);
		}

		const packageType: string | undefined = message_.split(':')[0];

		const msgInterceptors: Set<TMessageCallback> | undefined = this.packageTypeInterceptorCallbacks.get(packageType);
		if (msgInterceptors && (msgInterceptors.size > 0)) {
			const channelName: string = message_.substring(message_.indexOf(':') + 1);

			for (const msgInterceptor of msgInterceptors) {
				msgInterceptor(channelName);
			}

			// There are interceptors of this package type, don't proceed
			return;
		}

		switch (packageType) {
			case ON_NETWORK_CHANNEL_PUBLISH: {

				// Message format: nc-on-pub:{agentId}:{channelName}:{data}
				const firstColon = message_.indexOf(':');
				const secondColon = message_.indexOf(':', firstColon + 1);
				const thirdColon = message_.indexOf(':', secondColon + 1);

				const channelName: string = message_.slice(secondColon + 1, thirdColon);

				if (validateChannelNameOrThrow(channelName)) {
					if (this.channelCallbacks.has(channelName)) {
						this.receivePublish(channelName, message_.slice(thirdColon + 1));
					}
				}

				return;
			}

			case BROADCAST_OK: {
				this.broadcastStateManager.onOk(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case BROADCAST_ERROR: {
				this.broadcastStateManager.onError(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case BROADCAST_STATE: {
				this.broadcastStateManager.onState(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case CACHE_CURRENT: {
				this.liveCacheStateManager.onCurrent(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case CACHE_UPDATE: {
				this.liveCacheStateManager.onUpdate(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case CACHE_WRITER_OK: {
				this.liveCacheStateManager.onWriterOk(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case CACHE_GONE: {
				this.liveCacheStateManager.onGone(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case CACHE_ERROR: {
				this.liveCacheStateManager.onError(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case COLLECTION_SNAPSHOT: {
				this.collectionStateManager.onSnapshot(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case COLLECTION_OP: {
				this.collectionStateManager.onOp(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case COLLECTION_HASH: {
				this.collectionStateManager.onHash(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case COLLECTION_ERROR: {
				this.collectionStateManager.onError(message_.substring(message_.indexOf(':') + 1));

				return;
			}

			case SUBSCRIBED_NETWORK_CHANNEL_NAME: {
				// The ack for a re-subscribe issued from `resolveConnectedSocket`:
				// the join it belongs to resolved long before the drop, so no
				// interceptor is waiting for it. Expected, not an unhandled type.
				return;
			}

			case RPC_REQUEST: {
				const payload: RPCRequest<any> = JSON.parse(message_.substring(message_.indexOf(':') + 1));

				void this.socket
					.handleMessage(payload, (
						data: RPCResponse,
					) => {
						this.socket.send(`${RPC_RESPONSE}:${JSON.stringify(data)}`);
					});

				return;
			}

			case RPC_RESPONSE: {
				const payload = message_.substring(message_.indexOf(':') + 1);

				PicoLogger.log('🔌 Unhandled type rpc response', 'ws-client');
				PicoLogger.log(`payload: ${payload}`, 'ws-client');

				return;
			}

			default:
				if (message_.startsWith(`${ERROR}:`)) {
					// ! TODO HANDLE ERRORS BETTER throw new Error(message_.substring(message_.indexOf(':') + 1) ?? 'Unknown error');
				}

				PicoLogger.log(`🔌 Unhandled type: "${message_}"`, 'ws-client');
				return;
		}
	}

	/** A sealed payload is opened first; with a cipher, all payloads keep their order. */
	private receivePublish(
		channelName: TChannelName,
		raw: string,
	): void {
		const cipher: MessageCipher | undefined = this.messageCipher;

		if (!raw.startsWith(SEALED_PREFIX)) {
			if (cipher) {
				this.receiveChain = this.receiveChain.then(() => this.deliverPublish(channelName, raw));
			} else {
				this.deliverPublish(channelName, raw);
			}

			return;
		}

		if (!cipher) {
			console.error(`Dropped an encrypted message on channel "${channelName}": this Agent has no secretKey.`);

			return;
		}

		this.receiveChain = this.receiveChain
			.then(async (): Promise<void> => this.deliverPublish(channelName, await cipher.open(channelName, raw)))
			.catch(() => console.error(`Could not decrypt a message on channel "${channelName}": is the secretKey the same as the sender's?`));
	}

	private deliverPublish(
		channelName: TChannelName,
		raw: string,
	): void {
		// Decode the payload tag written by `publish`:
		//   'o:' → JSON, 's:' → raw string. Untagged payloads are
		//   treated as legacy raw strings.
		let data: string;
		if (raw.startsWith('o:')) {
			try {
				data = JSON.parse(raw.substring(2));
			} catch {
				data = raw.substring(2);
			}
		} else if (raw.startsWith('s:')) {
			data = raw.substring(2);
		} else {
			data = raw;
		}

		for (const cb of this.channelCallbacks.get(channelName) ?? []) {
			cb(data);
		}
	}

}
