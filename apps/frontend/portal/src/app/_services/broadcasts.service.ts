import { Injectable } from '@angular/core';
import {
	type Observable,
	Subject,
	distinctUntilChanged,
	filter,
	from,
	map,
	merge,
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

	// One poll tick at once, so a change shows without waiting for the next one.
	private readonly refresh$ = new Subject<void>();

	constructor(
		networksService: NetworksService,
	) {
		this.broadcasts$ = networksService.selectedNetwork$.pipe(
			filter((network: INetwork_S | null): network is INetwork_S => network !== null),
			map((network: INetwork_S): string => network.id),
			distinctUntilChanged(),
			switchMap((networkId: string) =>
				merge(timer(0, POLL_MS), this.refresh$).pipe(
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

	/** Polls at once: call it after a change, such as a delete. */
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
