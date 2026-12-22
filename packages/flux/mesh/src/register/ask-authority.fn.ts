import {
	type TAddress,
	type TNetworkId_S,
	UnknownClientError,
} from '@flux/shared/types';
import { retryOrThrow } from '@flux/shared/utils';
import type { GlobalRPCClient } from '../routing/rpc/core/global-rpc-client.class';
import type { NetworkAuthorityCache } from './network-authority-cache.class';

/**
 * Asks an Authority of the network, and returns its answer. A registered Authority whose socket is gone is removed,
 * and another one is asked. A slow Authority stays registered (FLUX-83): the call throws, and the Client tries again.
 */
export const askAuthority = <TMethods>(
	authorities: NetworkAuthorityCache,
	globalRPCClient: GlobalRPCClient<TMethods>,
	networkId: TNetworkId_S,
	method: TMethods,
	...params: unknown[]
): Promise<unknown> =>
	retryOrThrow(
		async (): Promise<unknown> => {
			const address: TAddress = await authorities.resolveAuthorityAddressOrThrow(networkId);

			try {
				return await globalRPCClient.call(address, method, ...params);
			} catch (error) {
				if (error instanceof UnknownClientError) {
					await authorities.removeUnresponsiveClient(networkId, address);
				}

				throw error;
			}
		},
		(error: unknown): boolean => error instanceof UnknownClientError,
		{
			retries: 10,
			delayMs: 50,
		},
	);
