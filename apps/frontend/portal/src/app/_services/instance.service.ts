import { Injectable } from '@angular/core';
import {
	type Observable,
	catchError,
	from,
	map,
	of,
	shareReplay,
} from 'rxjs';
import { api } from './api/api';

@Injectable({
	providedIn: 'root',
})
export class InstanceService {

	/**
	 * Whether the portal runs in self-hosted mode.
	 *
	 * The deployment sets it (`FLUX_SELF_HOSTED`), not the login method: the
	 * SaaS can use the master password too. Self-hosted instances have no
	 * subscription, no Broadcast limits and no billing.
	 */
	public readonly selfHosted$: Observable<boolean> = from(
		api.api.auth.config.get(),
	).pipe(
		map((response) => response.data?.isSelfHosted ?? true),
		catchError((error: unknown) => {
			console.error('Failed to load instance config', error);
			return of(true);
		}),
		shareReplay({ bufferSize: 1, refCount: false }),
	);

}
