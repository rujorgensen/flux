import {
	type TAddress,
	type TClientId,
	type TNetworkId_S,
} from '@flux/shared/types';
import {
	getMeshRedisConnection,
} from '../routing/redis/redis-connection.class';
import type {
	TFluxClientUID,
} from '@flux/shared/utils';
import {
	NetworkAuthorityRedisService,
} from '@flux/mesh/store/redis/network-authority';

export class NetworkAuthorityCache {

	private readonly redisConnection: NetworkAuthorityRedisService = new NetworkAuthorityRedisService(getMeshRedisConnection());

	/**
	 * Registers a network authority.
	 *
	 * @param { TNetworkId_S } networkId - The network ID to register on
	 * @param { TClientId } clientId - The socket ID of the authority
	 * @param { Bun.SocketAddress | null } ip - The client IP address
	 * @param { TFluxClientUID } [machineUID] - Optional machine UID
	 *
	 * @returns { Promise<void> }
	 */
	public async register(
		networkId: TNetworkId_S,
		clientId: TClientId,
		ip: Bun.SocketAddress | null,
		machineUID?: TFluxClientUID,
	): Promise<void> {
		await this.redisConnection
			.registerAuthority(
				networkId,
				clientId,
				ip,
				machineUID,
			);
	}

	/**
	 * Unregisters a network authority from the local network.
	 *
	 * @param { TClientId } clientId
	 * @param { TNetworkId_S } [networkId]
	 *
	 * @returns { Promise<void> }
	 */
	public async unregister(
		clientId: TClientId,
		networkId?: TNetworkId_S,
	): Promise<void> {
		await this.redisConnection
			.unregisterAuthority(
				clientId,
				networkId,
			);
	}

	/**
	 * Resolves a random network authority address for a given network ID. Always from Redis: a copy in this Process
	 * does not see that another Process removed an address (FLUX-84).
	 *
	 * @param { TNetworkId_S } networkId - The network ID to resolve an authority for
	 *
	 * @returns { Promise<TAddress> } The resolved authority address
	 */
	public async resolveAuthorityAddressOrThrow(
		networkId: TNetworkId_S,
	): Promise<TAddress> {
		const addresses: TAddress[] = await this.redisConnection
			.resolveAuthorityAddressesOrThrow(
				networkId,
			);

		return addresses[Math.floor(Math.random() * addresses.length)];
	}

	/**
	 * Unregisters a client globally.
	 *
	 * @param { TNetworkId_S } networkId
	 * @param { TAddress } networkAuthorityAddress - The address of the unresponsive client
	 */
	public removeUnresponsiveClient(
		networkId: TNetworkId_S,
		networkAuthorityAddress: TAddress,
	): Promise<boolean> {
		return this.redisConnection
			.unregisterGlobal(
				networkId,
				networkAuthorityAddress,
			)
			.then((count: number) => count === 1)
			;
	}

}
