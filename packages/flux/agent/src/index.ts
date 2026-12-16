export type {
	FluxAgentNetworkConnection,
	IMediaFrame,
	TMediaPath,
} from '@flux/shared/connection';

export type {
	TTrack,
	TTrackCodecs,
	TVideoTrack,
} from '@flux/shared/media';

export {
	FluxAgent,
} from './lib/flux-agent.class';

export {
	FluxBroadcast,
	FluxCacheSubscriber,
	FluxCacheWriter,
	FluxNetworkChannel,
	FluxSynchronizedList,
	FluxSynchronizedObject,
	defineLiveCache,
	defineSynchronizedList,
	defineSynchronizedObject,
} from '@flux/shared/connection';

export type {
	ILiveCacheContract,
	ILiveCacheOptions,
	ISynchronizedCollectionContract,
	ISynchronizedCollectionOptions,
	TCollectionErrorListener,
	TLiveCacheCodec,
} from '@flux/shared/connection';

export {
	FluxRemoteClient,
} from './lib/flux-remote-client.class';
