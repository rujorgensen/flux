import { Elysia } from 'elysia';
import { betterAuth } from '../../_decorators/auth.decorator';
import type { DragonflyLoadHistoryService } from '../../_services/dragonfly-load-history.service';

export const dragonflyController = (
    dragonflyLoadHistoryService: DragonflyLoadHistoryService,
) => new Elysia({ prefix: '/api/admin/dragonfly' })
    .use(betterAuth)

    /**
     * Reads one week of DragonFly memory and CPU samples. Flux admins only.
     *
     * '/api/admin/dragonfly/load-history'
     */
    .get(
        'load-history',
        async ({
            status,
            user,
        }) => {
            if (user.isFluxAdmin !== true) {
                return status(403);
            }

            return await dragonflyLoadHistoryService.readHistory();
        },
        {
            auth: true,
        });
