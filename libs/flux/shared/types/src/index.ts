// * Errors
export {
	UnknownClientError,
} from './lib/errors/unknown-client.error';
export {
	GlobalRPCTimeoutError,
} from './lib/errors/global-rpc-timeout.error';
export {
	NetworkAuthorityNotFoundError,
} from './lib/errors/network-authority-not-found.error';

export * from './lib/flux-shared';

export {
	type TChannelName,
	InvaliChannelNameError,
	validateChannelNameOrThrow,
} from './lib/channel.type';

export {
	type TBroadcastName,
	type TBroadcastOperation,
	type TBroadcastRole,
	type TBroadcastState,
	type IBroadcastListEntry,
	BROADCAST_LIST_ALL,
	isBroadcastName,
	isBroadcastRole,
} from './lib/broadcast.type';

export {
	type TCacheKeyName,
	type TCacheOperation,
	type TCacheErrorReason,
	type TCacheSubscriberAuthCallback,
	type TCacheWriterAuthCallback,
	InvalidCacheKeyNameError,
	validateCacheKeyNameOrThrow,
	MAX_CACHE_VALUE_BYTES,
	MESSAGE_ENVELOPE_BYTES,
	CACHE_ERROR_VALUE_TOO_LARGE,
	CACHE_ERROR_NOT_AUTHORIZED,
	CACHE_ERROR_QUOTA_EXCEEDED,
} from './lib/cache.type';

export {
	type TCollectionName,
	type TElementId,
	type TElementOpCode,
	type TSnapshotElement,
	type IAppliedElementOp,
	type TCollectionErrorReason,
	type TCollectionAuthCallback,
	ELEMENT_INSERT,
	ELEMENT_UPDATE,
	ELEMENT_DELETE,
	COLLECTION_ERROR_NOT_OPEN,
	COLLECTION_ERROR_SNAPSHOT_TOO_LARGE,
	InvalidCollectionNameError,
	validateCollectionNameOrThrow,
	isElementId,
	isElementPosition,
	hashElement,
	hashElements,
	parseElementOp,
} from './lib/collection.type';

export {
	type TAuthorizeCallback,
	checkAuthTicketShape,
	checkNAATTicketShape,
} from './lib/auth/auth.fn';

export type {
	TAuthenticationTicket,
	TNetworkAuthorityAuthenticationTicket,
} from './lib/auth/auth.types';

export {
	type IValidationSocketPackage,
	type IRegisterAutoritySocketPackage,
	type IConnectedNode,
	type TCallbackFunction,
	VALIDATION_ERROR_NO_NETWORK_AUTHORITY_SOCKET_PACKAGE,
	VALIDATION_ERROR_NO_NETWORK_SOCKET_PACKAGE,
	VALIDATION_ERROR_WS_DATA_SOCKET_PACKAGE,
} from './lib/flux-shared';

export * from './lib/low-level-ws.interfaces';

export type {
	IPackageStatus,
} from './lib/package-status.interfaces';

export {
	type TAgentOwnUId,
	validateAgentUIDOrThrow,
} from './lib/client.type';

export {
	type TProcessId,
	type TProcessAddress,
	type TMachineAddress,
	type TAddress,
	isAddress,
	splitAddressOrThrow,
	splitProcessAddress,
} from './lib/routing.type';

// * Types
export {
	type TNetworkId_S,
	type TNetworkToken_S,
	type TSubscription_S,
	type ITokenMetaData_S,
	validateNetworkIdOrThrow,
} from './lib/network.type';
export {
	type TClientId,
	isClientId,
} from './lib/client-id.type';

export type {
	TNetworkAgentCountAt,
} from './lib/agents/network-agent.type';

export type {
	INetworkChannel,
	INetworkChannelState,
	TNetworkChannelCountAt,
} from './lib/channels/network-channel.type';

export {
	MAX_CHANNEL_MEMBERS,
	MAX_CHANNEL_MEMBERS_BY_SUBSCRIPTION_TYPE,
} from './lib/channels/channel-capacity.utils';

export type {
	TNetworkAuthority,
	TNetworkAuthorityCountAt,
} from './lib/authorities/network-authority.type';
