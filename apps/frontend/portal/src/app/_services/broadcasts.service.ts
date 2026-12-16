import { Injectable } from '@angular/core';
import {
	type Observable,
	Subject,
	catchError,
	distinctUntilChanged,
	from,
	map,
	merge,
	shareReplay,
	switchMap,
} from 'rxjs';
import type { INetwork_S } from '@flux/shared/features/networks';
import type { TNetworkId_S } from '@flux/shared/types';
import { filterNil } from '$lib/app/_operators/filter-nil.operator';
import { api } from './api/api';
import { NetworksService } from './networks.service';
import { FluxNetworkAgentService } from './flux/flux-network.agent.service';
import { onBroadcastsUpdate$$ } from '$lib/app/data/flux/broadcasts.service.fn';

type TBroadcastsData = Awaited<ReturnType<ReturnType<typeof api.api.networks>['broadcasts']['get']>>['data'];
/** The answer of GET /api/networks/:networkId/broadcasts. */
export type TPortalBroadcasts = Extract<NonNullable<TBroadcastsData>, { broadcasts: unknown; }>;

/** The Broadcasts of the selected network, live: the backend publishes them on the internal network. */
@Injectable({
	providedIn: 'root',
})
export class BroadcastsService {

	public readonly broadcasts$: Observable<TPortalBroadcasts | null>;
	/** Broadcasts with a Broadcaster now. */
	public readonly liveCount$: Observable<number | null>;

	// Reads the Broadcasts again: the component calls it after a change it made itself.
	private readonly refresh$ = new Subject<void>();

	constructor(
		networksService: NetworksService,
		fluxNetworkAgentService: FluxNetworkAgentService,
	) {
		const read$ = (networkId: string): Observable<TPortalBroadcasts | null> =>
			from(api.api.networks({ networkId }).broadcasts.get()).pipe(
				map((response): TPortalBroadcasts | null => (response.data && ('broadcasts' in response.data)) ? response.data : null),
			);

		this.broadcasts$ = networksService.selectedNetwork$.pipe(
			filterNil(),
			map((network: INetwork_S): string => network.id),
			distinctUntilChanged(),
			switchMap((networkId: string) =>
				merge(
					// The first paint, and our own changes (a delete), come from the REST API.
					read$(networkId),
					this.refresh$.pipe(switchMap(() => read$(networkId))),
					// Everything else arrives on the live channel; without the
					// internal mesh connection, the REST answer stands.
					fluxNetworkAgentService.networkFluxAgent$$.pipe(
						switchMap((connection) => onBroadcastsUpdate$$(networkId as TNetworkId_S, connection)),
						catchError(() => []),
					),
				),
			),
			shareReplay({
				bufferSize: 1,
				refCount: true,
			}),
		);

		this.liveCount$ = this.broadcasts$.pipe(
			map((data: TPortalBroadcasts | null): number | null => data && data.broadcasts.filter((b): boolean => b.broadcaster !== undefined).length),
		);
	}

	/** Reads the Broadcasts again: call it after a change the Portal itself made. */
	public refresh(
	): void {
		this.refresh$.next();
	}

}

/** Bytes as B, kB, MB, GB or TB (powers of 1,000). */
export const formatBytes = (
	n: number,
): string => {
	const units: string[] = ['B', 'kB', 'MB', 'GB', 'TB'];
	let value: number = n;
	let unit: number = 0;

	while ((value >= 1_000) && (unit < units.length - 1)) {
		value /= 1_000;
		unit++;
	}

	return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};
