import type { BunRequest } from 'bun';
import * as nodeURL from 'node:url';
import {
	type TAddress,
	type TNetworkId_S,
	GlobalRPCTimeoutError,
	UnknownClientError,
	validateAgentUIDOrThrow,
	validateNetworkIdOrThrow,
	type TProcessAddress,
	NetworkAuthorityNotFoundError,
	splitAddressOrThrow,
} from '@flux/shared/types';
import {
	generateToken,
	normalizeAuthorityClaimOrThrow,
} from '../../auth/auth';
import type { GlobalRPCClient } from '../../routing/rpc/core/global-rpc-client.class';
import type { NetworkAuthorityCache } from '../../register/network-authority-cache.class';
import {
	type TFluxClientUID,
	validateMachineUID,
	retryOrThrow,
} from '@flux/shared/utils';
import { PicoLogger } from '@utils/pico-logger';

/**
 * This route is used to authorize an agent connection.
 *
 * @param { BunRequest } request - The incoming HTTP request
 * @param { NetworkAuthorityCache } networkAuthorityManager - The network authority manager
 * @param { GlobalRPCClient<'authorizeAgentConnection'> } globalRPCClient - The global RPC client
 *
 * @returns { Promise<Response> } The HTTP response with auth token or error
 */
export const authorizeAgentConnection = async (
	request: BunRequest,
	networkAuthorityManager: NetworkAuthorityCache,
	globalRPCClient: GlobalRPCClient<'authorizeAgentConnection'>,
) => {
	const urlWithParsedQuery: nodeURL.UrlWithParsedQuery = nodeURL.parse(request.url, true);

	// Find the network authority to authenticate with
	const networkIdString: string | string[] | undefined = urlWithParsedQuery.query['networkId'];

	try {
		validateNetworkIdOrThrow(networkIdString ?? '');
	} catch (error) {
		return new Response(
			error instanceof Error ? error.message : 'Unknown error validating network ID',
			{
				status: 500,
			},
		);
	}
	const networkId: TNetworkId_S = networkIdString as TNetworkId_S;

	if (!networkId) {
		return new Response('Missing networkId', {
			status: 500,
			headers: {
				'Access-Control-Allow-Origin': '*',
			},
		});
	}

	const text = await request.text();

	const contentType = request.headers
		.get('x-flux-content-type')
		?.toLowerCase();

	try {
		let networkAuthorityAddress: TAddress;

		const authorizedJWT: string = await retryOrThrow(
			async () => {
				networkAuthorityAddress = await networkAuthorityManager
					.resolveAuthorityAddressOrThrow(
						networkId,
					);

				const claim = await globalRPCClient
					.call(
						networkAuthorityAddress,
						'authorizeAgentConnection',
						`${contentType === 'application/json' ? 'json' : 'text'}:${text}`,
					)
					.catch(async (error: unknown) => {
						// No answer from a dead Process: the address is left over from
						// it, so remove it like an unknown client and try another one.
						if (
							(error instanceof GlobalRPCTimeoutError)
							&& !(await networkAuthorityManager.isOwnerProcessAlive(networkAuthorityAddress))
						) {
							const [machineAddress, processId, clientId] = splitAddressOrThrow(networkAuthorityAddress);

							throw new UnknownClientError(clientId, `${machineAddress}/${processId}` as TProcessAddress);
						}

						throw error;
					});

				// No claim is a refusal: the end of this route answers 401.
				return claim ? normalizeAuthorityClaimOrThrow(claim) : '';
			},
			(error: unknown) => {
				// This Process does not know the socket: the Authority is gone.
				if (error instanceof UnknownClientError) {
					void networkAuthorityManager
						.removeUnresponsiveClient(
							networkId,
							networkAuthorityAddress,
						)
						.catch((wasRemoved) => {
							if (wasRemoved) {
								PicoLogger.log('Successfully removed unresponsive client from network authority cache', 'authorizeAgentConnection');
							} else {
								PicoLogger.log('Failed to remove unresponsive client from network authority cache', 'authorizeAgentConnection');
							}
						})
						;

					return true;
				}

				// A timeout from a live Process means a slow answer, not a gone
				// Authority (FLUX-83). The socket close and the orphan cleanup
				// unregister a gone Authority.
				// Forget only the local copy, which can be stale when the Authority
				// moved to another Process, and fail this sign-on: the Agent retries.
				if (error instanceof GlobalRPCTimeoutError) {
					networkAuthorityManager
						.forgetCachedAddress(
							networkId,
							networkAuthorityAddress,
						);
				}

				return false;
			},
			{
				retries: 10,
				delayMs: 50,
				onRetry: (
					attempt: number,
					retries: number,
				) => {
					console.log(`[authorizeAgentConnection] Retrying... (attempt: ${attempt} of ${retries})`);
				},
			},
		);

		// const authorizedJWT: string = await globalRPCClient.call(
		//     networkAuthorityAddress,
		//     'authorizeAgentConnection',
		//     `${contentType === 'application/json' ? 'json' : 'text'}:${text}`
		// );

		if (authorizedJWT) {
			const requestedAgentUidString: string | string[] | undefined = urlWithParsedQuery.query['requestedAgentUid'];

			if (requestedAgentUidString) {
				try {
					validateAgentUIDOrThrow(requestedAgentUidString);
				} catch (error) {
					return new Response(
						error instanceof Error ? error.message : 'The requested agent ID is not valid',
						{
							status: 500,
						},
					);
				}
			}

			const cookies = request.cookies;

			// Set a cookie with various options
			cookies.set('claim', authorizedJWT, {
				maxAge: 60 * 60 * 24 * 7, // 1 week
				httpOnly: true,
				secure: true,
				path: '/',
			});

			const machineUIDString: string | string[] | undefined = urlWithParsedQuery.query['machineUID'];
			let machineUID: TFluxClientUID | undefined;
			if (machineUIDString && validateMachineUID(machineUIDString)) {
				machineUID = machineUIDString;
			}

			return new Response(
				generateToken({
					networkId,
					claim: authorizedJWT,
					agentUID: requestedAgentUidString as string,
					machineUID: machineUID,
				}),
				{
					headers: {
						'Content-Type': 'text/plain',
						'Access-Control-Allow-Origin': '*',
						//   'Set-Cookie': `sessionId=abc123; HttpOnly; Max-Age=3600; signed=true; Path=/;`,
					},
				},
			);
		}
	} catch (error) {
		console.error('Error authorizing:', error instanceof Error ? error.message : error);

		if (error instanceof NetworkAuthorityNotFoundError) {
			return new Response(error.message, {
				status: 401, // 401 'Unauthorized'
				headers: {
					'Access-Control-Allow-Origin': '*',
				},
			});
		}

		// The Authority refused the claim: its callback threw, and the RPC answer
		// carries the message as a string. Every other error is a Mesh fault, so
		// answer 500 and the Agent retries.
		if (typeof error !== 'string') {
			return new Response('Internal error', {
				status: 500,
				headers: {
					'Access-Control-Allow-Origin': '*',
				},
			});
		}
	}

	return new Response('Unauthorized', {
		status: 401,
		headers: {
			'Access-Control-Allow-Origin': '*',
		},
	});
};
