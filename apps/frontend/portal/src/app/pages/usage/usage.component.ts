import {
	ChangeDetectionStrategy,
	Component,
} from '@angular/core';
import { AsyncPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { type Observable, map } from 'rxjs';
import type { INetwork_S } from '@flux/shared/features/networks';
import { NetworksService } from '../../_services/networks.service';
import { InstanceService } from '../../_services/instance.service';
import { type TUsageState, UsageService } from '../../_services/usage.service';
import { formatBytes } from '../../_services/broadcasts.service';
import { UsageMeterComponent } from '../../components/usage-meter/usage-meter.component';

// The names the Billing page shows for each subscription.
const PLAN_NAMES: Record<INetwork_S['subscription'], string> = {
	free: 'Spark',
	medium: 'Surge',
	high: 'Storm',
};

/**
 * The usage of the network this month: the transfer allowance, and the storage
 * quota with the size of each collection and Live Cache key (FLUX-64, FLUX-71).
 */
@Component({
	selector: 'app-usage',
	imports: [AsyncPipe, RouterLink, UsageMeterComponent],
	templateUrl: './usage.component.html',
	styleUrl: './usage.component.scss',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UsagePageComponent {

	protected readonly usage$: Observable<TUsageState>;
	protected readonly plan$: Observable<string | null>;
	protected readonly selfHosted$: Observable<boolean>;
	protected readonly bytes: (n: number) => string = formatBytes;

	constructor(
		networksService: NetworksService,
		instanceService: InstanceService,
		usageService: UsageService,
	) {
		this.usage$ = usageService.usage$;
		this.selfHosted$ = instanceService.selfHosted$;
		this.plan$ = networksService.selectedNetwork$.pipe(
			map((network: INetwork_S | null): string | null => network && PLAN_NAMES[network.subscription]),
		);
	}

	/** A share of the quota; a small one reads "under 0.1 %", never a misleading 0 %. */
	protected share(
		bytes: number,
		limit: number,
	): string {
		const percent: number = (bytes / limit) * 100;

		return ((percent > 0) && (percent < 0.1)) ? '< 0.1 %' : `${percent.toFixed(percent < 10 ? 1 : 0)} %`;
	}

	/** `2026-12` as "December 2026". */
	protected monthName(
		month: string,
	): string {
		return new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
	}

}
