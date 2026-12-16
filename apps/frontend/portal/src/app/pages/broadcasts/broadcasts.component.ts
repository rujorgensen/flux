import {
	ChangeDetectionStrategy,
	Component,
	ElementRef,
	signal,
	viewChild,
} from '@angular/core';
import { AsyncPipe, DatePipe, DecimalPipe } from '@angular/common';
import { toast } from 'ngx-sonner';
import type { Observable } from 'rxjs';
import { api } from '$lib/app/_services/api/api';
import { NetworksService } from '../../_services/networks.service';
import { UsageMeterComponent } from '../../components/usage-meter/usage-meter.component';
import {
	type TPortalBroadcasts,
	BroadcastsService,
	formatBytes,
} from '../../_services/broadcasts.service';

// The modal close transition, see the scss.
const MODAL_CLOSE_MS: number = 150;

/** The Broadcasts of the network (ADR-0006): who sends, who receives, and how well (FLUX-29). */
@Component({
	selector: 'app-broadcasts',
	imports: [AsyncPipe, DatePipe, DecimalPipe, UsageMeterComponent],
	templateUrl: './broadcasts.component.html',
	styleUrls: ['./broadcasts.component.scss'],
	changeDetection: ChangeDetectionStrategy.OnPush,
	host: {
		'(document:keydown.escape)': 'cancelDelete()',
	},
})
export class BroadcastsPageComponent {

	protected readonly broadcasts$: Observable<TPortalBroadcasts | null>;
	protected readonly liveCount$: Observable<number | null>;
	protected readonly trackNames: readonly ('main' | 'sub' | 'audio')[] = ['main', 'sub', 'audio'];
	/** The offline Broadcast that waits for the delete confirm (FLUX-51). */
	protected readonly pendingDelete = signal<string | null>(null);
	protected readonly isDeleteModalOpen = signal<boolean>(false);
	protected readonly isDeleteModalClosing = signal<boolean>(false);
	protected readonly bytes: (n: number) => string = formatBytes;

	private readonly deleteDialog = viewChild<ElementRef<HTMLElement>>('deleteDialog');

	constructor(
		private readonly networksService: NetworksService,
		private readonly broadcastsService: BroadcastsService,
	) {
		this.broadcasts$ = broadcastsService.broadcasts$;
		this.liveCount$ = broadcastsService.liveCount$;
	}

	protected openDeleteModal(
		name: string,
	): void {
		this.pendingDelete.set(name);

		// Flip to open in the next frame, so the entry transition plays.
		this.isDeleteModalOpen.set(false);
		requestAnimationFrame(() => {
			this.isDeleteModalOpen.set(true);
			this.deleteDialog()?.nativeElement.focus();
		});
	}

	protected cancelDelete(
	): void {
		this.closeDeleteModal();
	}

	protected async confirmDelete(
	): Promise<void> {
		const name: string | null = this.pendingDelete();
		const network = this.networksService.selectedNetwork;

		if ((name === null) || (network === null)) {
			return;
		}

		this.closeDeleteModal();

		const { status } = await api.api.networks({ networkId: network.id }).broadcasts({ broadcastName: name }).delete();

		if (status === 204) {
			toast.success(`Broadcast "${name}" has been deleted.`);
		} else if (status === 409) {
			toast.error(`Broadcast "${name}" is live again, so the Portal cannot delete it.`);
		} else {
			toast.error('Could not delete the Broadcast. Try again.');
		}

		this.broadcastsService.refresh();
	}

	/**
	 * Plays the modal close transition, then removes the modal from the DOM.
	 */
	private closeDeleteModal(
	): void {
		if (!this.pendingDelete() || this.isDeleteModalClosing()) {
			return;
		}

		this.isDeleteModalClosing.set(true);

		setTimeout(() => {
			this.pendingDelete.set(null);
			this.isDeleteModalClosing.set(false);
		}, MODAL_CLOSE_MS);
	}

}
