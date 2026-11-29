import type {
    DragonflyLoadHistoryRepository,
    IDragonflyLoadSample,
    TDragonflyInstance,
} from '../repository/dragonfly-load-history.repository';
import type { RedisStatusService } from './redis-status.service';

export const DRAGONFLY_LOAD_RETENTION_MS: number = 7 * 24 * 60 * 60 * 1000;

/**
 * Samples memory and CPU of both DragonFly instances, for the history graphs
 * on the admin DragonFly page. Samples older than one week are pruned.
 */
export class DragonflyLoadHistoryService {

    constructor(
        private readonly _repository: DragonflyLoadHistoryRepository,
        private readonly _statusServices: Record<TDragonflyInstance, RedisStatusService>,
    ) {}

    public async takeSnapshot(
    ): Promise<void> {
        const sampledAt: Date = new Date();

        await Promise.all(
            (Object.entries(this._statusServices) as [TDragonflyInstance, RedisStatusService][])
                .map(async ([instance, statusService]) => {
                    try {
                        const status = await statusService.getRedisStatusOrThrow();

                        await this._repository.create({
                            instance,
                            memoryUsedBytes: Number(status.memory.used),
                            cpuSysSeconds: Number(status.cpu.sys),
                            cpuUserSeconds: Number(status.cpu.user),
                            sampledAt,
                        });
                    } catch (error: unknown) {
                        // Self-hosted setups may run only one of the two instances.
                        console.error(`❌ Failed to sample DragonFly load for '${instance}':`, error);
                    }
                }),
        );

        await this._repository.deleteOlderThan(new Date(sampledAt.getTime() - DRAGONFLY_LOAD_RETENTION_MS));
    }

    public readHistory(
    ): Promise<IDragonflyLoadSample[]> {
        return this._repository.readSince(new Date(Date.now() - DRAGONFLY_LOAD_RETENTION_MS));
    }
}
