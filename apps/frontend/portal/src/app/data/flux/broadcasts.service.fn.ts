import type { FluxAgentNetworkConnection, FluxNetworkChannel } from '@flux/shared/connection';
import type { TNetworkId_S } from '@flux/shared/types';
import { Observable } from 'rxjs';
import type { TPortalBroadcasts } from '../../_services/broadcasts.service';

/**
 * The Broadcasts of the network, as the Portal backend publishes them on the
 * internal network (FLUX-51): the same answer as the REST API, pushed on every
 * state change and on a short stats interval.
 */
export const onBroadcastsUpdate$$ = (
	networkId: TNetworkId_S,
	fluxAgentNetworkConnection: FluxAgentNetworkConnection,
): Observable<TPortalBroadcasts> => {
	return new Observable<TPortalBroadcasts>((subscriber) => {
		fluxAgentNetworkConnection.joinChannel(`networks-${networkId}-broadcasts`)
			.then((fluxNetworkChannel: FluxNetworkChannel) => {
				fluxNetworkChannel.onPublish<TPortalBroadcasts>((broadcasts: TPortalBroadcasts) => {
					subscriber.next(broadcasts);
				});
			})
			.catch((err: unknown) => subscriber.error(err));
	});
};
