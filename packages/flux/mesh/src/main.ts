import {
    type TAddress,
    type TChannelName,
    type TClientId,
    type TMachineAddress,
    type TProcessAddress,
    type TProcessId,
    type TAgentOwnUId,
    UnknownClientError,
    CONNECT_TO_CLIENT,
    SUBSCRIBE_NETWORK_CHANNEL_NAME,
    ERROR,
    RPC_RESPONSE,
    SUBSCRIBED_NETWORK_CHANNEL_NAME,
    NETWORK_CHANNEL_PUBLISH,
    validateChannelNameOrThrow,
    ON_NETWORK_CHANNEL_PUBLISH,
    AUTHORITY_CHANNEL_SUBSCRIBE,
    UNSUBSCRIBE_NETWORK_CHANNEL_NAME,
    UNSUBSCRIBED_NETWORK_CHANNEL_NAME,
    AUTHORITY_DISCONNECT_AGENT,
    AUTHORITY_AGENT_SUBSCRIBE,
    AUTHORITY_ON_AGENT_CONNECTED,
    AUTHORITY_ON_AGENT_DISCONNECTED,
    AUTHORITY_REVOKE_CHANNEL,
    CHANNEL_REVOKED,
    HEARTBEAT_PING,
    HEARTBEAT_PONG,
    TNetworkId_S,
    VALIDATION_ERROR_NO_NETWORK_AUTHORITY_SOCKET_PACKAGE,
    isAddress,
    BROADCAST_CREATE,
    BROADCAST_DELETE,
    BROADCAST_JOIN,
    BROADCAST_LEAVE,
} from '@flux/shared/types';
import * as Bun from 'bun';
import { nanoid } from 'nanoid';
import { OutgoingMessageRouter } from './routing/outgoing-message-router.class';
import { NetworkAuthorityCache } from './register/network-authority-cache.class';
import { NetworkAgentRedisCache } from './register/network-agent-redis-cache.class';
import {
    type TTokenPayload,
    verifyTokenOrThrow,
} from './auth/auth';
import { GlobalRPCClient } from './routing/rpc/core/global-rpc-client.class';
import { ProcessMessageRouter } from './routing/process-message-router.class';
import {
    GlobalWebRTCClient,
    WebRTCClient,
} from './_classes/web-rtc-client-interface.class';
import { facilitateWebRTCConnection } from './orchestrators/facilitate-webrtc-connection.class';
import {
    readMachineAddress,
    readProcessAddress,
    readProcessId,
    processInboxChannel,
} from './routing/addressing.utils';
import { OPTIONS_RESPONSE } from './_routes/options.route';
import { authorizeNetworkAuthority } from './_routes/auth/network-authority.post.route';
import { authorizeAgentConnection } from './_routes/auth/network-client.post.route';
import type {
    RPCResponse,
    TRPCResponseCallbackFunction,
} from '@flux/shared/ws';
import * as nodeURL from 'node:url';
import {
    type RedisConnection,
    getMeshRedisConnection,
} from './routing/redis/redis-connection.class';
import { GlobalChannelPubsub, type TGlobalChannel } from './routing/global-channel/global-channel-pubsub.class';
import {
    NetworkChannelManager,
} from './business-logic/channels/channel-manager.class';
import {
    readSubscriptionTypeFromClaim,
} from './business-logic/channels/channel-manager.utils';
import { PicoLogger } from '@utils/pico-logger';
import { resolveRelaySecret } from '@flux/relay';
import { TConnectedClientSocket } from './connected-client-socket.types';
import { AgentManager } from './_managers/agent.manager';
import { AuthorityManager } from './_managers/authority.manager';
import { interactWithNpc } from './_routes/npc-interact.get.route';
import { truncateString } from '@flux/shared/utils';
import { ProcessClass } from './business-logic/processes/process.class';
import { onSocketClosed } from './_ws-handlers/ws-socket-close';
import { NetworkAgentService } from './register/network-agent.service';
import { DEFAULT_MACHINE_SOCKET_DIR, MachinePath } from './routing/machine-path/machine-path.class';
import { decodeFrame } from './routing/machine-path/frame.utils';
import { ChannelDelivery } from './routing/channel-delivery/channel-delivery.class';
import { BroadcastRepository } from './business-logic/broadcasts/broadcast.repository';
import { BroadcastService } from './business-logic/broadcasts/broadcast.service';

PicoLogger.configure({
    allowScopes: '*',
});

const clientMap: Map<TClientId, TConnectedClientSocket> = new Map();

/** Where the Mesh tells an Authority about its network's Agents (#555). */
const agentEventsChannel = (
    networkId: TNetworkId_S,
): TGlobalChannel => `~/networks/${networkId}/agent-events` as TGlobalChannel;
const processId: TProcessId = readProcessId();
const machineAddress: TMachineAddress = readMachineAddress();
const processAddress: TProcessAddress = readProcessAddress();

const UPDATE_INTERVAL = 3_000;

const clientRPCResponseCallbacks: Map<
    TClientId,
    Set<TRPCResponseCallbackFunction>
> = new Map();

// const incommingClientMessageRouter: IncommingClientMessageRouter = new IncommingClientMessageRouter(
//     (
//         clientId: TClientId,
//         onMessage: TCallbackFunction,
//     ) => {
//         clientCallbacks.set(clientId, [onMessage]);
//     },
// );

type TWebSocketData = {};

/**
 * `/relay/` on the host the client connected to, so the Frames pass the same
 * proxy as the Mesh socket (ADR-0006). A proxy in front says which host and
 * scheme the client used. A client that sends other headers only misleads itself.
 */
const relayUrlOf = (
    request: Request,
): string => {
    const url: URL = new URL(request.url);
    const first = (header: string): string | undefined => request.headers.get(header)?.split(',')[0]?.trim() || undefined;
    const scheme: string = first('x-forwarded-proto') ?? url.protocol.slice(0, -1);
    const host: string = first('x-forwarded-host') ?? url.host;

    return `${((scheme === 'https') || (scheme === 'wss')) ? 'wss' : 'ws'}://${host}/relay/`;
};

type TOptions = {
    port?: number;
    redisConnectionString?: string;
    hardcodedNetworkCredentials?: Map<TNetworkId_S, string>,
};

export class FluxMeshServer {

    private readonly redisConnection: RedisConnection = getMeshRedisConnection();
    private readonly onReadyListeners: Set<() => void> = new Set();
    private readonly bunServer: Bun.Server<TWebSocketData>;
    private readonly globalChannelPubsub: GlobalChannelPubsub;
    private readonly channelManager: NetworkChannelManager;
    private readonly broadcastService: BroadcastService;
    private readonly agentManager: AgentManager;
    // Listens for kicks sent by the Portal; without it an authority kick reaches no process.
    private readonly authorityManager: AuthorityManager;
    private readonly processClass: ProcessClass;
    private readonly networkAgentService: NetworkAgentService;
    private readonly machinePath: MachinePath;
    private readonly channelDelivery: ChannelDelivery;
    // Cleared on stop, so a stopped server never touches Redis again.
    private readonly timers: Array<ReturnType<typeof setTimeout>> = [];

    constructor(
        private readonly optionsOrPort?: TOptions | number,
    ) {
        const port: number = typeof this.optionsOrPort === 'number' ? this.optionsOrPort : (this.optionsOrPort?.port ?? 5_100);

        const networkAuthorityRedisCache: NetworkAuthorityCache = new NetworkAuthorityCache();
        const networkAgentRedisCache: NetworkAgentRedisCache = new NetworkAgentRedisCache();

        // One inbox for frames from other Processes, over the machine path or Redis.
        const onProcessFrame = (frame: string): void => {
            const decoded = decodeFrame(frame);

            if (decoded?.kind === 'C') {
                this.channelDelivery.receiveFromMachine(decoded.channel);

                return;
            }

            // A direct frame is only ever for this Process; never route it on.
            if (decoded?.address === processAddress) {
                processMessageRouter.message(processAddress, decoded.message);
            } else if (decoded?.address.startsWith(`${processAddress}/`)) {
                try {
                    outgoingMessageRouter.message(decoded.address as TAddress, decoded.message);
                } catch (error) {
                    PicoLogger.warn(`Dropped direct message for '${decoded.address}': ${error instanceof Error ? error.message : String(error)}`, 'routing');
                }
            }
        };

        // The machine Delivery Path (ADR-0005). An empty FLUX_MACHINE_SOCKET_DIR turns it off.
        this.machinePath = new MachinePath(
            process.env['FLUX_MACHINE_SOCKET_DIR'] ?? DEFAULT_MACHINE_SOCKET_DIR,
            processAddress,
            onProcessFrame,
        );

        // Direct frames the machine path could not carry arrive here through Redis.
        this.redisConnection.subscribe(
            processInboxChannel(processAddress),
            (frame: string) => onProcessFrame(frame),
        );

        const outgoingMessageRouter: OutgoingMessageRouter = new OutgoingMessageRouter(
            this.machinePath,
            // passToLocalClient:
            (
                clientId: TClientId,
                message: string,
            ) => {
                const client: TConnectedClientSocket | undefined = clientMap.get(clientId);

                if (!client) {
                    throw new UnknownClientError(clientId, processAddress);
                }

                client.send(message);
            }
        );
        const processMessageRouter: ProcessMessageRouter = new ProcessMessageRouter(this.machinePath);

        const globalRPCClient: GlobalRPCClient<
            'authorizeAgentConnection' | 'authorizeChannelAccess' | 'authorizeBroadcastAccess'
        > = new GlobalRPCClient(outgoingMessageRouter, processMessageRouter);

        // An arrow: the socket handlers below are methods with their own `this`.
        const publishAgentEvent = (networkId: TNetworkId_S, message: string): void => void this.globalChannelPubsub
            .publish(agentEventsChannel(networkId), message)
            .catch((error: unknown) => PicoLogger.error(`Could not publish an Agent event: ${String(error)}`, 'agent-events'));

        this.bunServer = Bun.serve({
            port,
            idleTimeout: 0, // deactivate timeout
            routes: {
                // ****************************************************************************
                // *** Authenticate Network Authority
                // ****************************************************************************
                '/auth/network-authority': {
                    OPTIONS: OPTIONS_RESPONSE,
                    POST: (request: Bun.BunRequest) =>
                        authorizeNetworkAuthority(
                            request,
                            optionsOrPort instanceof Object ? optionsOrPort.hardcodedNetworkCredentials : undefined,
                        ),
                },

                // ****************************************************************************
                // *** Authenticate Client on Network
                // ****************************************************************************
                '/auth/network-client': {
                    OPTIONS: OPTIONS_RESPONSE,
                    POST: (request: Bun.BunRequest) =>
                        authorizeAgentConnection(
                            request,
                            networkAuthorityRedisCache,
                            globalRPCClient,
                        ),
                },

                // ****************************************************************************
                // *** Health
                // ****************************************************************************
                // Container healthcheck target: proves the HTTP server is up and routing.
                '/health': {
                    OPTIONS: OPTIONS_RESPONSE,
                    GET: () => new Response('ok'),
                },

                // ****************************************************************************
                // *** NPC Interaction
                // ****************************************************************************
                '/*': {
                    OPTIONS: OPTIONS_RESPONSE,
                    GET: interactWithNpc,
                },
            },

            async fetch(
                request: Request,
                server: Bun.Server<TWebSocketData>, //  Bun.Server<TWebsocketData>,
            ) {
                // Upgrade the request to a WebSocket

                //      const cookies = request.headers.get('Cookie');
                // const token = cookies['X-Token'];
                //         console.log('CVookies: ', cookies);

                const token: string | string[] | undefined = nodeURL.parse(request.url, true)
                    .query['token'];

                try {
                    const decodedToken: TTokenPayload = verifyTokenOrThrow(token);

                    const socketId: TClientId = nanoid() as TClientId;

                    const upgraded = server
                        .upgrade(
                            request,
                            {
                                data: {
                                    ip: server.requestIP(request),
                                    id: socketId,
                                    networkId: decodedToken.networkId,
                                    isAuthority: decodedToken.isAuthority,
                                    address: `${machineAddress}/${processId}/${socketId}`,
                                    claim: decodedToken.claim,
                                    uid: decodedToken.agentUID,
                                    machineUID: decodedToken.machineUID,
                                    channelNames: new Set(),
                                    broadcasts: new Map(),
                                    relayUrl: relayUrlOf(request),
                                    sequence: 0,
                                    throughput: {
                                        bytes: 0,
                                        packets: 0,
                                    },
                                },
                            },
                        );

                    if (!upgraded) {
                        return new Response('Request upgrade failed', {
                            status: 500,
                            headers: {
                                'Access-Control-Allow-Origin': '*',
                            },
                        });
                    }
                } catch {
                    console.error('Token verification failed');

                    return new Response('Token verification failed', {
                        status: 500,
                    });
                }

                return new Response('Upgrade failed', { status: 500 });
            },

            websocket: {
                // Specify the type of ws.data
                data: {} as TConnectedClientSocket,
                perMessageDeflate: true,
                maxPayloadLength: 1024 * 1024, // 1 MB
                // publishToSelf: true,

                // Server-side liveness (#488, the symmetric half of the client heartbeat):
                // Bun sends protocol pings automatically (`sendPings` defaults to true) and
                // every WebSocket client runtime auto-pongs — no client code involved — so a
                // quiet-but-healthy connection stays alive, while a dead/half-open one stops
                // answering and is closed within this window. The close handler then
                // unregisters it, which bounds how long a zombie authority/agent registration
                // can linger (previously: until an RPC happened to be routed at it and failed).
                // NB: this is the *websocket* idleTimeout — the server-level `idleTimeout: 0`
                // above only governs HTTP requests. Semantics are pinned by ws-idle-timeout.spec.ts.
                idleTimeout: 120, // Seconds

                // A socket is opened, validate it
                async open(
                    _ws: TConnectedClientSocket,
                ): Promise<void> {
                    clientMap.set(_ws.data.id, _ws);

                    try {
                        if (_ws.data.isAuthority) {
                            PicoLogger.log(`👮 Authority connected to network '${truncateString(_ws.data.networkId)}' at address: '${_ws.data.address}'`, 'ws-connection');

                            await networkAuthorityRedisCache
                                .register(
                                    _ws.data.networkId,
                                    _ws.data.id,
                                    _ws.data.ip,
                                    _ws.data.machineUID,
                                );

                        } else {
                            PicoLogger.log(`🤵 Agent connected: ${_ws.data.id}`, 'ws-connection');

                            await networkAgentRedisCache
                                .registerAgent(
                                    _ws.data.networkId,
                                    _ws.data.id,
                                    _ws.data.ip,
                                    _ws.data.address,
                                    _ws.data.throughput,
                                    _ws.data.uid,
                                    _ws.data.machineUID,
                                );

                            // The claim is what the Authority returned: it can map its session to this address (#555).
                            publishAgentEvent(_ws.data.networkId, `${AUTHORITY_ON_AGENT_CONNECTED}:${JSON.stringify({ address: _ws.data.address, claim: _ws.data.claim })}`);

                            _ws.data.rtcClient = new WebRTCClient(
                                processAddress,
                                _ws.send.bind(_ws),
                                (cb: TRPCResponseCallbackFunction) => {
                                    const cbs:
                                        | Set<TRPCResponseCallbackFunction>
                                        | undefined = clientRPCResponseCallbacks.get(
                                            _ws.data.id
                                        );

                                    clientRPCResponseCallbacks.set(
                                        _ws.data.id,
                                        cbs === undefined ? new Set([cb]) : cbs.add(cb)
                                    );
                                }
                            );
                        }

                        // Let the client detect readyState. Regular ping cannot be detected by the WebSocket client in the browser 
                        _ws.send('isReady');
                    } catch (error) {
                        PicoLogger.error(`Failed to register client ${_ws.data.id}: ` + error, 'ws-connection');

                        clientMap.delete(_ws.data.id);

                        // Unwind any partial registration so we don't leak Redis state for a connection that never came up.
                        try {
                            if (_ws.data.isAuthority) {
                                await networkAuthorityRedisCache
                                    .unregister(
                                        _ws.data.id,
                                        _ws.data.networkId,
                                    );
                            } else {
                                await networkAgentRedisCache
                                    .unregister(
                                        _ws.data.id,
                                        _ws.data.networkId,
                                        _ws.data.uid
                                            ? {
                                                clientOwnUId: _ws.data.uid,
                                                networkId: _ws.data.networkId,
                                            }
                                            : undefined,
                                    );
                            }
                        } catch (cleanupError) {
                            PicoLogger.error(`Failed to unregister client ${_ws.data.id} after registration error: ` + cleanupError, 'ws-connection');
                        }

                        _ws.close(1011, 'Failed to register client');
                    }
                },

                message: async (
                    ws: TConnectedClientSocket,
                    message_: string | Buffer,
                ) => {

                    if (typeof message_ !== 'string') {
                        throw new Error('Message is not a string');
                    }

                    // Calculate the throughput
                    const packageSize: number = new TextEncoder().encode(message_).length;
                    ws.data.throughput.bytes = ws.data.throughput.bytes + packageSize;
                    ws.data.throughput.packets++;

                    const packageType: string | undefined = message_.split(':')[0];

                    switch (packageType) {
                        case HEARTBEAT_PING: {
                            // Client-driven keepalive: echo so the client can arm a pong
                            // deadline and detect a half-open socket (see #488).
                            ws.send(HEARTBEAT_PONG);

                            return;
                        }

                        case AUTHORITY_DISCONNECT_AGENT: {
                            if (!ws.data.isAuthority) {
                                ws.close(4000, 'Bad behavior');
                                return;
                            }

                            const agentAddress: TAddress = message_.substring(message_.indexOf(':') + 1) as TAddress;

                            if (!isAddress(agentAddress)) {
                                ws.send(`${ERROR}:Invalid agent address`);
                                return;
                            }

                            // Only an Agent of the Authority's own network.
                            this.agentManager.kick(agentAddress, ws.data.networkId);

                            return;
                        }

                        case AUTHORITY_REVOKE_CHANNEL: {
                            if (!ws.data.isAuthority) {
                                ws.close(4000, 'Bad behavior');
                                return;
                            }

                            // arc:{address}:{channelName}
                            const rest: string = message_.substring(message_.indexOf(':') + 1);
                            const agentAddress: TAddress = rest.substring(0, rest.indexOf(':')) as TAddress;
                            const channelNameString: string = rest.substring(rest.indexOf(':') + 1);

                            try {
                                validateChannelNameOrThrow(channelNameString);
                            } catch {
                                ws.send(`${ERROR}:Invalid channel name`);
                                return;
                            }

                            if (!isAddress(agentAddress)) {
                                ws.send(`${ERROR}:Invalid agent address`);
                                return;
                            }

                            this.agentManager.revokeChannel(agentAddress, ws.data.networkId, channelNameString as TChannelName);

                            return;
                        }

                        case AUTHORITY_AGENT_SUBSCRIBE: {
                            if (!ws.data.isAuthority) {
                                ws.close(4000, 'Bad behavior');
                                return;
                            }

                            const channel: TGlobalChannel = agentEventsChannel(ws.data.networkId);

                            ws.subscribe(channel);
                            void this.globalChannelPubsub.listen(channel);

                            return;
                        }

                        case AUTHORITY_CHANNEL_SUBSCRIBE: {
                            if (!ws.data.isAuthority) {
                                ws.close(4000, 'Bad behavior');
                                return;
                            }

                            // Subscribe to the events, also from Channels on other processes
                            for (const event of ['channel-created', 'channel-empty']) {
                                const channel = `~/networks/${ws.data.networkId}/${event}` as TGlobalChannel;

                                ws.subscribe(channel);
                                void this.globalChannelPubsub.listen(channel);
                            }

                            return;
                        }

                        case BROADCAST_CREATE:
                        case BROADCAST_DELETE:
                        case BROADCAST_JOIN:
                        case BROADCAST_LEAVE: {
                            await this.broadcastService.handle(
                                ws,
                                packageType,
                                message_.substring(message_.indexOf(':') + 1),
                            );

                            return;
                        }

                        case NETWORK_CHANNEL_PUBLISH: {
                            const firstColon = message_.indexOf(':');
                            const secondColon = message_.indexOf(':', firstColon + 1);

                            const channelName: string = message_.slice(
                                firstColon + 1,
                                secondColon
                            );
                            const data: string = message_.slice(secondColon + 1);

                            if (validateChannelNameOrThrow(channelName)) {
                                if (ws.data.channelNames.has(channelName)) {
                                    // Don't publish to self
                                    this.channelDelivery.publish(
                                        ws,
                                        ws.data.id,
                                        ++ws.data.sequence,
                                        ws.data.networkId,
                                        channelName,
                                        `${ON_NETWORK_CHANNEL_PUBLISH}:${ws.data.id}:${channelName}:${data}`,
                                    );

                                    // Add the usage to the channel
                                    this.channelManager
                                        .increaseUsageCount(
                                            ws.data.networkId,
                                            channelName,
                                            packageSize,
                                        );
                                } else {
                                    // Publishing to a channel you never joined is dropped by
                                    // design, but dropping it silently makes the sender look
                                    // healthy while nothing is delivered. Say so.
                                    PicoLogger.warn(`Client '${ws.data.id}' published to channel '${channelName}' without having joined it. Message dropped.`, 'channel-publish');
                                }
                            }

                            return;
                        }

                        case SUBSCRIBE_NETWORK_CHANNEL_NAME: {
                            const channelNameString: string = message_.substring(message_.indexOf(':') + 1);

                            try {
                                validateChannelNameOrThrow(channelNameString);
                            } catch {
                                ws.send(`${ERROR}:Not authorized`);
                                return;
                            }

                            const channelName: TChannelName = channelNameString as TChannelName;

                            if (ws.data.channelNames.has(channelName)) {
                                ws.send(`${ERROR}:Agent is already subscribed to channnel`);

                                return;
                            }

                            let networkAuthorityAddress: TAddress;
                            try {
                                networkAuthorityAddress = await networkAuthorityRedisCache
                                    .resolveAuthorityAddressOrThrow(
                                        ws.data.networkId,
                                    );
                            } catch (error) {
                                PicoLogger.error(`Failed to resolve network authority address for networkId '${ws.data.networkId}': ${error instanceof Error ? error.message : 'Unknown error'}`, 'not-authorized');

                                ws.send(`${ERROR}:${VALIDATION_ERROR_NO_NETWORK_AUTHORITY_SOCKET_PACKAGE}`);
                                return;
                            }

                            try {
                                const canHaveMembers = await this.channelManager.canHaveMembers(
                                    ws.data.networkId,
                                    channelName,
                                    readSubscriptionTypeFromClaim(ws.data.claim),
                                );

                                if (!canHaveMembers) {
                                    ws.send(`${ERROR}:Channel limit is reached`);
                                    return;
                                }

                                try {
                                    const authorized: unknown = await globalRPCClient.call(
                                        networkAuthorityAddress,
                                        'authorizeChannelAccess',
                                        channelName,
                                        ws.data.claim,
                                    );

                                    if (authorized) {
                                        ws.subscribe(`networks/${ws.data.networkId}/channels/${channelName}`);
                                        await this.channelManager
                                            .joinNetworkChannel(
                                                ws.data.networkId,
                                                channelName,
                                                ws.data.address,
                                            );

                                        // Subscribe-before-ack: the Channel's Redis channel is live before the Client may publish.
                                        await this.channelDelivery
                                            .addLocalMember(
                                                ws.data.networkId,
                                                channelName,
                                            );

                                        ws.data.channelNames.add(channelName);
                                        ws.send(`${SUBSCRIBED_NETWORK_CHANNEL_NAME}:${channelName}`);
                                        PicoLogger.log(`🎉 Client was authorized on channel name '${channelName}'`, 'authorized');
                                    } else {
                                        console.error(`Client was not authorized to connect to channel name '${channelName}'`);
                                        ws.send(`${ERROR}:Not authorized`);
                                    }
                                } catch (error) {
                                    if (error instanceof Error) {
                                        ws.send(`${ERROR}:${error.message}`);
                                        break;
                                    }

                                    console.error('Unknown error', error);
                                    ws.send(`${ERROR}:Unknown error`);
                                }
                            } catch (error) {
                                const message = error instanceof Error
                                    ? error.message
                                    : 'Unknown error';
                                PicoLogger.error(`Failed to authorize channel access for networkId '${ws.data.networkId}' and channel '${channelName}': ${message}`, 'not-authorized');

                                ws.send(`${ERROR}:${message}`);
                                return;
                            }
                            return;
                        }

                        case UNSUBSCRIBE_NETWORK_CHANNEL_NAME: {
                            const channelNameString: string = message_.substring(message_.indexOf(':') + 1);

                            try {
                                validateChannelNameOrThrow(channelNameString);
                            } catch {
                                ws.send(`${ERROR}:Not authorized`);
                                return;
                            }

                            const channelName: TChannelName = channelNameString as TChannelName;

                            if (!ws.data.channelNames.has(channelName)) {
                                ws.send(`${ERROR}:Cannot unsubscribe. Agent is not connected to the channnel`);

                                return;
                            }

                            try {
                                await this.leaveChannel(ws, channelName);
                                ws.send(`${UNSUBSCRIBED_NETWORK_CHANNEL_NAME}:${channelName}`);
                                console.log(`🚪 Client left channel name '${channelName}'`);

                            } catch (error) {
                                if (error instanceof Error) {
                                    ws.send(`${ERROR}:${error.message}`);
                                    break;
                                }

                                console.error('Unknown error', error);
                                ws.send(`${ERROR}:Unknown error`);
                            }

                            return;
                        }

                        case RPC_RESPONSE: {
                            const rpcResponseMessage: RPCResponse = JSON.parse(
                                message_.substring(message_.indexOf(':') + 1)
                            ) as RPCResponse;

                            PicoLogger.log('📡 Received RPC response.', 'rpc');

                            processMessageRouter.message(
                                rpcResponseMessage.rpcProcessAddress,
                                message_
                            );

                            const cbs: Set<TRPCResponseCallbackFunction> | undefined =
                                clientRPCResponseCallbacks.get(ws.data.id);

                            for (const clientCallback of cbs ?? []) {
                                clientCallback(rpcResponseMessage);
                            }

                            return;
                        }

                        case CONNECT_TO_CLIENT: {
                            const initiatingClient: WebRTCClient | undefined =
                                ws.data.rtcClient;

                            if (!initiatingClient) {
                                console.warn('Initiating client could not be resolved');
                            }

                            const clientOwnUId: TAgentOwnUId = message_.substring(
                                message_.indexOf(':') + 1
                            ) as TAgentOwnUId;
                            const networkClientAddress: TAddress = await networkAgentRedisCache
                                .resolveClientAddressByUid(
                                    ws.data.networkId,
                                    clientOwnUId
                                );

                            const remoteClient: GlobalWebRTCClient = new GlobalWebRTCClient(
                                networkClientAddress,
                                outgoingMessageRouter,
                                processMessageRouter
                            );

                            if (initiatingClient) {
                                void facilitateWebRTCConnection(
                                    initiatingClient,
                                    remoteClient,
                                );
                            } else {
                                ws.send(`${ERROR}:RPC clients could not be resolved`);
                            }

                            return;
                        }
                    }
                },

                // A socket is closed
                close: onSocketClosed(
                    clientMap,
                    networkAuthorityRedisCache,
                    () => this.networkAgentService,
                    (networkId: TNetworkId_S, channelName: TChannelName) => this.channelDelivery.removeLocalMember(networkId, channelName),
                    (ws: TConnectedClientSocket) => this.broadcastService.leaveAll(ws),
                ),

                // The socket is ready to receive more data
                drain() {
                    PicoLogger.log('Socket drained', 'ws-connection');
                },
            },
        });

        this.globalChannelPubsub = new GlobalChannelPubsub(
            this.redisConnection,
            this.bunServer,
            processAddress,
        );
        this.channelManager = new NetworkChannelManager(this.globalChannelPubsub);
        this.broadcastService = new BroadcastService(
            new BroadcastRepository(this.redisConnection),
            this.globalChannelPubsub,
            async (
                ws: TConnectedClientSocket,
                name: string,
            ): Promise<unknown> => globalRPCClient.call(
                await networkAuthorityRedisCache.resolveAuthorityAddressOrThrow(ws.data.networkId),
                'authorizeBroadcastAccess',
                name,
                ws.data.claim,
            ),
            // `{machine}/{process}/{socket}`: the socket ID is the clientMap key.
            (address: TAddress): boolean => clientMap.has(address.slice(address.lastIndexOf('/') + 1) as TClientId),
            resolveRelaySecret(process.env['FLUX_MEDIA_RELAY_SECRET'], process.env['FLUX_MESH_REDIS_URL'] as string)
                .then((secret: string) => ({ url: process.env['FLUX_MEDIA_RELAY_URL'] || undefined, secret }))
                .catch((error: unknown) => {
                    PicoLogger.error(`No Media Relay secret, so no Frames can flow: ${error instanceof Error ? error.message : String(error)}`, 'broadcast');

                    return undefined;
                }),
        );
        this.channelDelivery = new ChannelDelivery(
            this.redisConnection,
            this.bunServer,
            this.machinePath,
            this.channelManager,
            processAddress,
        );
        this.networkAgentService = new NetworkAgentService(
            networkAgentRedisCache,
            this.redisConnection,
            this.channelManager,
            (networkId: TNetworkId_S, address: TAddress): void => publishAgentEvent(networkId, `${AUTHORITY_ON_AGENT_DISCONNECTED}:${address}`),
        );
        this.agentManager = new AgentManager(
            this.redisConnection,
            clientMap,
            this.networkAgentService,
            async (clientId: TClientId, networkId: TNetworkId_S, channelName: TChannelName): Promise<void> => {
                const agent: TConnectedClientSocket | undefined = clientMap.get(clientId);

                // Only an Agent of the Authority's network, and only a channel it joined.
                if (!agent || agent.data.isAuthority || (agent.data.networkId !== networkId) || !agent.data.channelNames.has(channelName)) {
                    return;
                }

                await this.leaveChannel(agent, channelName);
                agent.send(`${CHANNEL_REVOKED}:${channelName}`);
            },
        );
        this.authorityManager = new AuthorityManager(
            this.redisConnection,
            clientMap,
            networkAuthorityRedisCache,
        );
        this.processClass = new ProcessClass(
            this.redisConnection,
            this.networkAgentService,
            networkAuthorityRedisCache,
            (processAddress: TProcessAddress) => this.broadcastService.releaseProcess(processAddress),
        );

        // Cleanup of processes that crashed, and of this Process's own Broadcast
        // entries for sockets that are gone (an earlier run with the same address).
        const cleanup = (): void => {
            void this.processClass
                .cleanupOrphans(machineAddress)
                .then(() => this.broadcastService.releaseStaleMembers(processAddress))
                .then(() => PicoLogger.log('Cleanup complete', 'startup'))
                .catch(() => PicoLogger.error('Cleanup failed', 'startup'))
                ;
        };

        // Check if there is any cleanup to do from previous run in case of crash
        this.timers.push(setTimeout(cleanup, UPDATE_INTERVAL + 100));
        this.timers.push(setInterval(cleanup, 300_000)); // Every 5 minutes

        // Register at once (FLUX-32): a Process that dies before its first
        // heartbeat must still be found dead, or its clients, Authorities and
        // Broadcast seats stay in Redis.
        const registered: Promise<void> = this.processClass
            .setConnected(`${machineAddress}/${processId}`)
            .catch((error: unknown) => PicoLogger.error(`Could not register the Process: ${String(error)}`, 'startup'));

        // TODO: DETECT WHEN READY
        this.timers.push(setTimeout(() => {
            void registered.then(() => {
                console.log(`🚀 Flux mesh server running on localhost:${port}`);

                this.timers.push(setInterval(() => {
                    void this.processClass
                        .setConnected(`${machineAddress}/${processId}`);
                }, UPDATE_INTERVAL));

                for (const cb of this.onReadyListeners) {
                    cb();
                }
            });
        }, 50));
    }

    /** The socket leaves the channel, here and in Redis. */
    private async leaveChannel(
        ws: TConnectedClientSocket,
        channelName: TChannelName,
    ): Promise<void> {
        ws.unsubscribe(`networks/${ws.data.networkId}/channels/${channelName}`);
        await this.channelManager
            .leaveNetworkChannel(
                ws.data.networkId,
                channelName,
                ws.data.address,
            );

        ws.data.channelNames.delete(channelName);
        this.channelDelivery.removeLocalMember(ws.data.networkId, channelName);
    }

    public onReady(
        fn: () => void,
    ): void {
        this.onReadyListeners.add(fn);
    }

    /**
     * Reaps clients left behind by processes that died without disconnecting.
     * Runs on a timer internally; public so tests can drive it deterministically.
     */
    public cleanupOrphans(
    ): Promise<void> {
        return this.processClass
            .cleanupOrphans(machineAddress);
    }

    /**
     * Gracefully shuts down the server.
     */
    public async stop(
    ): Promise<void> {
        clientMap.clear();
        for (const timer of this.timers) {
            clearTimeout(timer);
        }
        this.channelDelivery.stop();
        this.machinePath.stop();

        // 'true': Force stop and close all active connections
        await this.bunServer.stop(true);
        // The close handlers free the Broadcast seats: Redis must still be there.
        await this.broadcastService.drain();
        await this.processClass.setDisconnected(`${machineAddress}/${processId}`);
        await this.redisConnection.disconnect();
    }
}
