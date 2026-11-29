import { describe, expect, it, vi } from 'vitest';
import { BehaviorSubject } from 'rxjs';
import {
    type FluxAgentNetworkConnection,
    FluxAgent,
} from '@persistica/flux-agent';
import type { INetwork_S } from '@flux/shared/features/networks';
import type { NetworksService } from '../networks.service';
import { FluxNetworkAgentService } from './flux-network.agent.service';

describe('FluxNetworkAgentService', () => {
    // A second `connect()` is a re-sign-on that drops the socket. The count
    // streams then fail to join their channels and freeze on the old network.
    it('connects once, also when the selected network changes', () => {
        const connect = vi
            .spyOn(FluxAgent.prototype, 'connect')
            .mockResolvedValue({} as FluxAgentNetworkConnection);
        const selectedNetwork$ = new BehaviorSubject<INetwork_S | null>(null);
        const service = new FluxNetworkAgentService({
            selectedNetwork$,
        } as unknown as NetworksService);

        const subscription = service.networkFluxAgent$$.subscribe();

        selectedNetwork$.next({ id: 'alpha' } as INetwork_S);
        selectedNetwork$.next({ id: 'bravo' } as INetwork_S);

        expect(connect).toHaveBeenCalledTimes(1);

        subscription.unsubscribe();
        connect.mockRestore();
    });
});
