import { validateNetworkIdOrThrow, type TNetworkId_S } from '@flux/shared/types';
import Elysia from 'elysia';
import { auth } from '@backend/portal/auth';
import { networkRepository } from '../../_decorators/network-service.decorator';

export const networkIdValidatorPlugin = new Elysia()
    .derive({
        as: 'scoped'
    }, ({ params: { networkId } }) => {

        if (!validateNetworkIdOrThrow(networkId)) {
            throw new Error('Will not actually be thrown');
        }

        return {
            networkId,
        };
    })
    ;

class UnauthorizedHttpError extends Error {
    status = 401;

    constructor(
    ) {
        super('Unauthorized: a valid session is required');
    }
}

class NetworkMembershipHttpError extends Error {
    status = 403;

    constructor(
    ) {
        super('Forbidden: you are not a member of this network');
    }
}

/**
 * Guards every per-network route: the request must carry a valid session, and
 * the session user must be a member of the `:networkId` network (FLUX-39).
 *
 * Routes without a `:networkId` parameter are skipped, so the plugin is safe
 * to use on controllers that also expose routes outside the
 * `/api/networks/:networkId/...` scope.
 */
export const networkAccessPlugin = new Elysia({ name: 'network-access' })
    .error({
        UnauthorizedHttpError,
        NetworkMembershipHttpError,
    })
    .onBeforeHandle({
        as: 'scoped',
    }, async ({ params, request: { headers } }) => {

        // Routes without a ':networkId' parameter (for example network create
        // and list) have no membership to check; at runtime Elysia passes
        // `params: null` for them, even though the type says otherwise.
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        const networkId: string | undefined = params?.['networkId'];

        if (!networkId) {
            return;
        }

        const session = await auth.api.getSession({
            headers,
        });

        if (!session) {
            throw new UnauthorizedHttpError();
        }

        const isMember: boolean = await networkRepository
            .isUserMemberOfNetwork(
                session.user.id,
                networkId as TNetworkId_S,
            );

        if (!isMember) {
            throw new NetworkMembershipHttpError();
        }
    })
    ;
