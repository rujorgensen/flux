import { Injectable } from '@angular/core';
import {
	type Observable,
	catchError,
	distinctUntilChanged,
	from,
	map,
	of,
	shareReplay,
	startWith,
	switchMap,
} from 'rxjs';
import type { INetwork_S } from '@flux/shared/features/networks';
import { filterNil } from '$lib/app/_operators/filter-nil.operator';
import { api } from './api/api';
import { NetworksService } from './networks.service';

type TUsageData = Awaited<ReturnType<ReturnType<typeof api.api.networks>['usage']['get']>>['data'];

/** The answer of GET /api/networks/:networkId/usage. */
export type TPortalUsage = Extract<NonNullable<TUsageData>, { transfer: unknown; }>;

/** Loading, the usage, or a failed read: the page shows each one differently. */
export type TUsageState =
	{ readonly status: 'loading'; }
	| { readonly status: 'ready'; readonly usage: TPortalUsage; }
	| { readonly status: 'error'; };

/** The usage of the selected network this month (FLUX-64, FLUX-71). */
@Injectable({
	providedIn: 'root',
})
export class UsageService {

	public readonly usage$: Observable<TUsageState>;

	constructor(
		networksService: NetworksService,
	) {
		this.usage$ = networksService.selectedNetwork$.pipe(
			filterNil(),
			map((network: INetwork_S): string => network.id),
			distinctUntilChanged(),
			switchMap((networkId: string) =>
				from(api.api.networks({ networkId }).usage.get()).pipe(
					map((response): TUsageState =>
						(response.data && ('transfer' in response.data))
							? { status: 'ready', usage: response.data }
							: { status: 'error' },
					),
					catchError(() => of<TUsageState>({ status: 'error' })),
					startWith<TUsageState>({ status: 'loading' }),
				),
			),
			shareReplay({
				bufferSize: 1,
				refCount: true,
			}),
		);
	}

}
