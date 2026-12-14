import type { FluxAgentNetworkConnection, FluxNetworkChannel } from '@flux/shared/connection';
import { TNetworkId_S } from '@flux/shared/types';
import { Observable } from 'rxjs';

export const onDataUsageUpdate$$ = (
	networkId: TNetworkId_S,
	fluxAgentNetworkConnection: FluxAgentNetworkConnection,
): Observable<number> => {
	return new Observable<number>((subscriber) => {
		fluxAgentNetworkConnection.joinChannel(`networks-${networkId}-total-data-usage`)
			.then((fluxNetworkChannel: FluxNetworkChannel) => {
				const handler = (networkTotalUsage: number) => {
					subscriber.next(networkTotalUsage);
				};
				fluxNetworkChannel.onPublish<number>(handler);

				return () => {
					console.warn('TODO: implement offPublish to stop listening to agent count updates when there are no subscribers');
					// fluxNetworkChannel.offPublish(handler);
				};
			})
			.catch((err) => subscriber.error(err));
	});
};
