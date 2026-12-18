import { describe, expect, it } from 'bun:test';
import type { BunRequest } from 'bun';
import {
	type TAddress,
	type TNetworkId_S,
	GlobalRPCTimeoutError,
	UnknownClientError,
	type TClientId,
	type TProcessAddress,
} from '@flux/shared/types';
import type { GlobalRPCClient } from '../../routing/rpc/core/global-rpc-client.class';
import type { NetworkAuthorityCache } from '../../register/network-authority-cache.class';
import { authorizeAgentConnection } from './network-client.post.route';

const NETWORK_ID: TNetworkId_S = 'network-a' as TNetworkId_S;
const AUTHORITY_ADDRESS: TAddress = 'machine/process/authority' as TAddress;

type TCacheCalls = {
	removed: TAddress[];
	forgotten: TAddress[];
};

const fakeCache = (
	calls: TCacheCalls,
): NetworkAuthorityCache =>
	({
		resolveAuthorityAddressOrThrow: (): Promise<TAddress> => Promise.resolve(AUTHORITY_ADDRESS),
		removeUnresponsiveClient: (
			_networkId: TNetworkId_S,
			address: TAddress,
		): Promise<boolean> => {
			calls.removed.push(address);

			return Promise.resolve(true);
		},
		forgetCachedAddress: (
			_networkId: TNetworkId_S,
			address: TAddress,
		): void => {
			calls.forgotten.push(address);
		},
	}) as unknown as NetworkAuthorityCache;

const failingRPC = (
	error: Error,
): GlobalRPCClient<'authorizeAgentConnection'> =>
	({
		call: (): Promise<never> => Promise.reject(error),
	}) as unknown as GlobalRPCClient<'authorizeAgentConnection'>;

const signOnRequest = (): BunRequest =>
	new Request(
		`http://mesh.test/auth/network-client?networkId=${NETWORK_ID}`,
		{
			method: 'POST',
			body: 'claim',
		},
	) as unknown as BunRequest;

describe('Agent sign-on when the Authority RPC fails (FLUX-83)', () => {
	it('keeps the Authority registered after a timeout, because a slow answer does not mean it is gone', async () => {
		const calls: TCacheCalls = { removed: [], forgotten: [] };

		const response: Response = await authorizeAgentConnection(
			signOnRequest(),
			fakeCache(calls),
			failingRPC(new GlobalRPCTimeoutError('authorizeAgentConnection')),
		);

		expect(calls.removed).toEqual([]);
		// The local cache can hold an address from a closed socket on another
		// Process: forget it, so the next sign-on reads Redis again.
		expect(calls.forgotten).toEqual([AUTHORITY_ADDRESS]);
		// A Mesh fault, not a refusal: the Agent retries a 500.
		expect(response.status).toBe(500);
	});

	it('removes the Authority when this Process does not know its socket', async () => {
		const calls: TCacheCalls = { removed: [], forgotten: [] };

		await authorizeAgentConnection(
			signOnRequest(),
			fakeCache(calls),
			failingRPC(new UnknownClientError('authority' as TClientId, 'machine/process' as TProcessAddress)),
		);

		expect(calls.removed).toContain(AUTHORITY_ADDRESS);
	});
});
