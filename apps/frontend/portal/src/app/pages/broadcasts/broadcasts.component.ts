import {
    ChangeDetectionStrategy,
    Component,
} from '@angular/core';
import { AsyncPipe, DatePipe, DecimalPipe } from '@angular/common';
import {
    type Observable,
    distinctUntilChanged,
    filter,
    from,
    map,
    switchMap,
    timer,
} from 'rxjs';
import type { INetwork_S } from '@flux/shared/features/networks';
import { api } from '$lib/app/_services/api/api';
import { NetworksService } from '../../_services/networks.service';

type TBroadcastsData = Awaited<ReturnType<ReturnType<typeof api.api.networks>['broadcasts']['get']>>['data'];
/** The answer of GET /api/networks/:networkId/broadcasts. */
export type TPortalBroadcasts = Extract<NonNullable<TBroadcastsData>, { broadcasts: unknown; }>;

// The Relay writes stats every 5 s.
const POLL_MS: number = 5_000;

/** The Broadcasts of the network (ADR-0006): who sends, who receives, and how well (FLUX-29). */
@Component({
    selector: 'app-broadcasts',
    imports: [AsyncPipe, DatePipe, DecimalPipe],
    templateUrl: './broadcasts.component.html',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BroadcastsPageComponent {
    protected readonly broadcasts$: Observable<TPortalBroadcasts | null>;
    protected readonly trackNames: readonly ('main' | 'sub' | 'audio')[] = ['main', 'sub', 'audio'];

    constructor(
        networksService: NetworksService,
    ) {
        this.broadcasts$ = networksService.selectedNetwork$.pipe(
            filter((network: INetwork_S | null): network is INetwork_S => network !== null),
            map((network: INetwork_S): string => network.id),
            distinctUntilChanged(),
            switchMap((networkId: string) => timer(0, POLL_MS).pipe(
                switchMap(() => from(api.api.networks({ networkId }).broadcasts.get())),
                map((response): TPortalBroadcasts | null => (response.data && 'broadcasts' in response.data) ? response.data : null),
            )),
        );
    }

    protected bytes(
        n: number,
    ): string {
        const units: string[] = ['B', 'kB', 'MB', 'GB', 'TB'];
        let value: number = n;
        let unit: number = 0;

        while ((value >= 1_000) && (unit < units.length - 1)) {
            value /= 1_000;
            unit++;
        }

        return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
    }
}
