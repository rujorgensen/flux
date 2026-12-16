import { Injectable } from '@angular/core';
import {
	type Observable,
	distinctUntilChanged,
	filter,
	from,
	map,
	shareReplay,
	switchMap,
	timer,
} from 'rxjs';
import type { INetwork_S } from '@flux/shared/features/networks';
import { api } from './api/api';
import { NetworksService } from './networks.service';

type TBroadcastsData = Awaited<ReturnType<ReturnType<typeof api.api.networks>['broadcasts']['get']>>['data'];
/** The answer of GET /api/networks/:networkId/broadcasts. */
export type TPortalBroadcasts = Extract<NonNullable<TBroadcastsData>, { broadcasts: unknown; }>;

// The Relay writes stats every 5 s.
const POLL_MS: number = 5_000;

/** The Broadcasts of the selected network, polled while someone listens (sidebar, dashboard, Broadcasts page). */
@Injectable({
	providedIn: 'root',
})
export class BroadcastsService {

	public readonly broadcasts$: Observable<TPortalBroadcasts | null>;
	/** Broadcasts with a Broadcaster now. */
	public readonly liveCount$: Observable<number | null>;

	constructor(
		networksService: NetworksService,
	) {
		this.broadcasts$ = networksService.selectedNetwork$.pipe(
			filter((network: INetwork_S | null): network is INetwork_S => network !== null),
			map((network: INetwork_S): string => network.id),
			distinctUntilChanged(),
			switchMap((networkId: string) =>
				timer(0, POLL_MS).pipe(
					switchMap(() => from(api.api.networks({ networkId }).broadcasts.get())),
					map((response): TPortalBroadcasts | null => (response.data && ('broadcasts' in response.data)) ? response.data : null),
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
