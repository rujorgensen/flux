/**
 * Returns a flux agent connection to the provided network ID, if valid identification is provided.
 */
import { Injectable } from '@angular/core';
import {
    type FluxAgentNetworkConnection,
    FluxAgent,
} from '@persistica/flux-agent';
import {
    type Observable,
    from,
    shareReplay,
    switchMap,
    take,
} from 'rxjs';
import { NetworksService } from '../networks.service';
import { resolveInternalMeshDomain } from './internal-mesh-domain.fn';
import { filterNil } from '$lib/app/_operators/filter-nil.operator';

@Injectable({
    providedIn: 'root',
})
export class FluxNetworkAgentService {

    public readonly networkFluxAgent$$: Observable<FluxAgentNetworkConnection>;

    constructor(
        networksService: NetworksService,
    ) {
        // Connect once. The internal network does not depend on the selected
        // network. A second `connect()` is a re-sign-on: it drops the socket, so
        // every `joinChannel` made at that moment rejects, and the count
        // streams built on it error and freeze on the old network's value.
        this.networkFluxAgent$$ = networksService
            .selectedNetwork$
            .pipe(
                filterNil(),
                take(1),
                switchMap(() => from(new FluxAgent(
                    'internal-network',
                    {
                        domain: resolveInternalMeshDomain(
                            typeof window !== 'undefined'
                                ? window.location
                                : undefined,
                        ),
                    })
                    .connect('code-to-access-network'))),
                shareReplay(1),
            );
    }
}
