import type { PrismaClient } from '@prisma-types/flux';

export type TDragonflyInstance = 'portal' | 'mesh';

export interface IDragonflyLoadSample {
    instance: TDragonflyInstance;
    memoryUsedBytes: number;
    cpuSysSeconds: number;
    cpuUserSeconds: number;
    sampledAt: Date;
}

export class DragonflyLoadHistoryRepository {

    constructor(
        private readonly _prismaClient: PrismaClient,
    ) {}

    public async create(
        sample: IDragonflyLoadSample,
    ): Promise<void> {
        await this._prismaClient.dragonflyLoadHistory.create({
            data: {
                ...sample,
                memoryUsedBytes: BigInt(sample.memoryUsedBytes),
            },
        });
    }

    public async readSince(
        from: Date,
    ): Promise<IDragonflyLoadSample[]> {
        const rows = await this._prismaClient.dragonflyLoadHistory.findMany({
            where: {
                sampledAt: { gte: from },
            },
            orderBy: {
                sampledAt: 'asc',
            },
            select: {
                instance: true,
                memoryUsedBytes: true,
                cpuSysSeconds: true,
                cpuUserSeconds: true,
                sampledAt: true,
            },
        });

        return rows.map((row) => ({
            ...row,
            instance: row.instance as TDragonflyInstance,
            memoryUsedBytes: Number(row.memoryUsedBytes),
        }));
    }

    public async deleteOlderThan(
        cutoff: Date,
    ): Promise<number> {
        const { count } = await this._prismaClient.dragonflyLoadHistory.deleteMany({
            where: {
                sampledAt: { lt: cutoff },
            },
        });

        return count;
    }
}
