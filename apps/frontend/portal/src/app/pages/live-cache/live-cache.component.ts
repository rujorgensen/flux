import {
	ChangeDetectionStrategy,
	Component,
} from '@angular/core';
import { AsyncPipe, DecimalPipe } from '@angular/common';
import type { Observable } from 'rxjs';
import { type TUsageState, UsageService } from '../../_services/usage.service';
import { formatBytes } from '../../_services/broadcasts.service';
import { UsageMeterComponent } from '../../components/usage-meter/usage-meter.component';

/**
 * The Live Cache keys and Synchronized collections of the network: their size, and who listens now
 * (FLUX-76). The usage totals stay on the overview.
 */
@Component({
	selector: 'app-live-cache',
	imports: [AsyncPipe, DecimalPipe, UsageMeterComponent],
	templateUrl: './live-cache.component.html',
	styleUrl: './live-cache.component.scss',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LiveCachePageComponent {

	protected readonly usage$: Observable<TUsageState>;
	protected readonly bytes: (n: number) => string = formatBytes;

	constructor(
		usageService: UsageService,
	) {
		this.usage$ = usageService.usage$;
	}

}
