import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import type { Observable } from 'rxjs';
import { NetworkTokensComponent } from '../../components/network-tokens/network-tokens.component';
import { NetworksService } from '../../_services/networks.service';
import { toast } from 'ngx-sonner';
import type {
    INetwork_S,
} from '@flux/shared/features/networks';

/** Pause that matches the modal close transition, see general-settings.component.scss. */
const MODAL_CLOSE_MS = 150;

@Component({
    selector: 'app-general-settings',
    imports: [
        CommonModule,
        NetworkTokensComponent,
    ],
    templateUrl: './general-settings.component.html',
    styleUrls: ['./general-settings.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GeneralSettingsPageComponent {
    protected readonly selectedNetwork$: Observable<INetwork_S | null>;

    // Delete network confirmation (FLUX-18): the network is snapshotted when
    // the modal opens, so a network switch mid-dialog cannot change the target.
    protected readonly pendingDeleteNetwork = signal<INetwork_S | null>(null);
    protected readonly deleteConfirmText = signal<string>('');
    protected readonly isDeleteModalOpen = signal<boolean>(false);
    protected readonly isDeleteModalClosing = signal<boolean>(false);

    protected readonly expectedDeletePhrase = computed<string>(
        () => `delete ${this.pendingDeleteNetwork()?.alias ?? ''}`,
    );

    protected readonly deleteConfirmValid = computed<boolean>(
        () => this.deleteConfirmText().trim() === this.expectedDeletePhrase(),
    );

    constructor(
        private readonly networksService: NetworksService,
    ) {
        this.selectedNetwork$ = this.networksService.selectedNetwork$;
    }

    protected openDeleteModal(
        network: INetwork_S,
    ): void {
        this.deleteConfirmText.set('');
        this.pendingDeleteNetwork.set(network);

        // Flip to open in the next frame, so the entry transition plays
        // instead of the modal entering the DOM in its final state.
        this.isDeleteModalOpen.set(false);
        requestAnimationFrame(() => this.isDeleteModalOpen.set(true));
    }

    protected cancelDelete(): void {
        this.closeDeleteModal();
    }

    protected async confirmDelete(): Promise<void> {
        const network = this.pendingDeleteNetwork();
        if (network && this.deleteConfirmValid()) {
            this.closeDeleteModal();
            await this.networksService.deleteNetwork(network.id);
            toast.success(`Network "${network.alias}" has been deleted.`);
        }
    }

    protected onDeleteConfirmChange(
        value: string,
    ): void {
        this.deleteConfirmText.set(value);
    }

    protected copyDeletePhrase(): void {
        navigator.clipboard.writeText(this.expectedDeletePhrase()).catch((err: unknown) => {
            console.error('Failed to copy delete phrase to clipboard', err);
        });
    }

    /**
     * Plays the modal close transition, then removes the modal from the DOM.
     */
    private closeDeleteModal(): void {
        if (!this.pendingDeleteNetwork() || this.isDeleteModalClosing()) {
            return;
        }

        this.isDeleteModalClosing.set(true);

        setTimeout(() => {
            this.pendingDeleteNetwork.set(null);
            this.deleteConfirmText.set('');
            this.isDeleteModalClosing.set(false);
        }, MODAL_CLOSE_MS);
    }
}
