import type { TBroadcastName } from './broadcast.type';
import type { TCacheKeyName } from './cache.type';
import type { TCollectionName } from './collection.type';
import type { TChannelName } from './channel.type';
import type { TAgentOwnUId } from './client.type';

/**
 * The lowest level of WebSocket interactions.
 */
export const RPC_REQUEST = 'rpc-request';
export const RPC_RESPONSE = 'rpc-response';
export const CONNECT_TO_CLIENT = 'connect-to-client';

// * Channel
export const NETWORK_CHANNEL_PUBLISH = 'nc-pub';
export const ON_NETWORK_CHANNEL_PUBLISH = 'nc-on-pub';
export const SUBSCRIBE_NETWORK_CHANNEL_NAME = 'subscribe-to-nc-name';
export const SUBSCRIBED_NETWORK_CHANNEL_NAME = 'subscribed-to-nc-name';
export const UNSUBSCRIBE_NETWORK_CHANNEL_NAME = 'unsubscribe-nc-name';
export const UNSUBSCRIBED_NETWORK_CHANNEL_NAME = 'unsubscribed-nc-name';

// * For authority-scoped events
export const AUTHORITY_ON_CREATE_CHANNEL = 'acc';
export const AUTHORITY_ON_EMPTY_CHANNEL = 'aec';
export const AUTHORITY_CHANNEL_SUBSCRIBE = 'acs';
export const AUTHORITY_DISCONNECT_AGENT = 'ada';

// * Agent sessions (#555). The Authority asks for the events once per socket:
//   aas                              Authority → Mesh
//   aac:{"address":…,"claim":…}      Mesh → Authority: an Agent of the network connected
//   aad:{address}                    Mesh → Authority: an Agent of the network is gone
// and removes one Agent from one channel:
//   arc:{address}:{channelName}      Authority → Mesh
//   nc-revoked:{channelName}         Mesh → that Agent
export const AUTHORITY_AGENT_SUBSCRIBE = 'aas';
export const AUTHORITY_ON_AGENT_CONNECTED = 'aac';
export const AUTHORITY_ON_AGENT_DISCONNECTED = 'aad';
export const AUTHORITY_REVOKE_CHANNEL = 'arc';
export const CHANNEL_REVOKED = 'nc-revoked';

// * Broadcast (ADR-0006)
// Authority → Mesh: create, delete and list. Agent → Mesh: join and leave.
export const BROADCAST_CREATE = 'b-create';
export const BROADCAST_DELETE = 'b-delete';
// b-list:* → b-ok:b-list:*:{JSON IBroadcastListEntry[]}. A Mesh before 0.0.55 does not answer.
export const BROADCAST_LIST = 'b-list';
export const BROADCAST_JOIN = 'b-join';
export const BROADCAST_LEAVE = 'b-leave';
// Mesh → client, the answer to one of the four above:
//   b-ok:{op}:{name}              (b-ok:b-join:{name}:{role}:{state} for a join)
//   b-err:{op}:{name}:{reason}
// The answer to b-list is b-ok:b-list:*:{json}.
export const BROADCAST_OK = 'b-ok';
export const BROADCAST_ERROR = 'b-err';
// Mesh → every Member: b-state:{name}:{live|offline|deleted}
export const BROADCAST_STATE = 'b-state';

// * Live Cache (ADR-0007). Agent → Mesh: join, leave, writer open, set, delete.
// The answer to a join is c-cur (the stored value, no payload segment = absent),
// then c-upd on every set and c-gone on every delete. The answer to a writer
// open is c-wok when the Authority approves; set and delete need an approved
// writer on the same socket. A failed request answers c-err:{op}:{key}:{reason}.
export const CACHE_JOIN = 'c-join';
export const CACHE_LEAVE = 'c-leave';
export const CACHE_WRITER_OPEN = 'c-wr';
export const CACHE_WRITER_OK = 'c-wok';
export const CACHE_SET = 'c-set';
export const CACHE_DELETE = 'c-del';
export const CACHE_CURRENT = 'c-cur';
export const CACHE_UPDATE = 'c-upd';
export const CACHE_GONE = 'c-gone';
export const CACHE_ERROR = 'c-err';

// * Synchronized collections (ADR-0008). The message shapes are in collection.type.ts.
export const COLLECTION_OPEN = 'sc-open';
export const COLLECTION_CLOSE = 'sc-close';
export const COLLECTION_READ = 'sc-read';
export const COLLECTION_HASH = 'sc-hash';
export const COLLECTION_OP = 'sc-op';
export const COLLECTION_SNAPSHOT = 'sc-snap';
export const COLLECTION_ERROR = 'sc-err';

// * Heartbeat — client-driven keepalive so a half-open socket (close code 1006,
// no close frame) is detected; the mesh echoes every ping with a pong.
export const HEARTBEAT_PING = 'hb-ping';
export const HEARTBEAT_PONG = 'hb-pong';

// * Errors
export const ERROR = 'e';

// Allowed message types on the ws interface
export type TFluxWebSocketClientMessage =
	typeof AUTHORITY_CHANNEL_SUBSCRIBE
	| typeof AUTHORITY_AGENT_SUBSCRIBE
	| typeof HEARTBEAT_PING
	| `${typeof AUTHORITY_DISCONNECT_AGENT}:${string}`
	| `${typeof AUTHORITY_REVOKE_CHANNEL}:${string}:${TChannelName}`
	| `${typeof BROADCAST_CREATE | typeof BROADCAST_DELETE | typeof BROADCAST_JOIN | typeof BROADCAST_LEAVE}:${TBroadcastName}`
	| `${typeof BROADCAST_LIST}:*`
	| `${typeof CACHE_JOIN | typeof CACHE_LEAVE | typeof CACHE_WRITER_OPEN | typeof CACHE_DELETE}:${TCacheKeyName}`
	| `${typeof CACHE_SET}:${TCacheKeyName}:${string}`
	| `${typeof COLLECTION_OPEN | typeof COLLECTION_CLOSE | typeof COLLECTION_READ | typeof COLLECTION_HASH}:${TCollectionName}`
	| `${typeof COLLECTION_OP}:${TCollectionName}:${string}`
	| `${typeof CONNECT_TO_CLIENT}:${TAgentOwnUId}`
	| `${typeof NETWORK_CHANNEL_PUBLISH}:${TChannelName}:${string}`
	| `${typeof SUBSCRIBE_NETWORK_CHANNEL_NAME}:${TChannelName}`
	| `${typeof UNSUBSCRIBE_NETWORK_CHANNEL_NAME}:${TChannelName}`
	| `${typeof RPC_REQUEST}:${string}`
	| `${typeof RPC_RESPONSE}:${string}`;
