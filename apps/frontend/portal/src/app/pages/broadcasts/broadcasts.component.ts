import {
	ChangeDetectionStrategy,
	Component,
} from '@angular/core';
import { AsyncPipe, DatePipe, DecimalPipe } from '@angular/common';
import type { Observable } from 'rxjs';
import { UsageMeterComponent } from '../../components/usage-meter/usage-meter.component';
import {
	type TPortalBroadcasts,
	BroadcastsService,
	formatBytes,
} from '../../_services/broadcasts.service';

/** The Broadcasts of the network (ADR-0006): who sends, who receives, and how well (FLUX-29). */
@Component({
	selector: 'app-broadcasts',
	imports: [AsyncPipe, DatePipe, DecimalPipe, UsageMeterComponent],
	templateUrl: './broadcasts.component.html',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BroadcastsPageComponent {

	protected readonly broadcasts$: Observable<TPortalBroadcasts | null>;
	protected readonly liveCount$: Observable<number | null>;
	protected readonly trackNames: readonly ('main' | 'sub' | 'audio')[] = ['main', 'sub', 'audio'];
	protected readonly bytes: (n: number) => string = formatBytes;

	constructor(
		broadcastsService: BroadcastsService,
	) {
		this.broadcasts$ = broadcastsService.broadcasts$;
		this.liveCount$ = broadcastsService.liveCount$;
	}

}
