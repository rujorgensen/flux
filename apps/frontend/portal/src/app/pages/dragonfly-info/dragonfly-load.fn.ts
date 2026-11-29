import type { IChartDataset } from '../../components/chart/chart.component';

export type TDragonflyInstance = 'portal' | 'mesh';

export interface ICpuSample {
    /** Cumulative CPU seconds since the DragonFly server started. */
    sys: number;
    user: number;
    at: Date;
}

export interface IDragonflyLoadSample {
    instance: TDragonflyInstance;
    memoryUsedBytes: number;
    cpuSysSeconds: number;
    cpuUserSeconds: number;
    sampledAt: Date | string;
}

export interface ILoadCharts {
    labels: string[];
    memory: IChartDataset[];
    cpu: IChartDataset[];
}

/**
 * CPU usage between two samples, in percent of one core (200 = two full cores).
 * DragonFly reports CPU as cumulative seconds, so only a difference gives a rate.
 * Null when no rate can be derived, e.g. after a DragonFly restart.
 */
export const cpuPercent = (
    previous: ICpuSample,
    next: ICpuSample,
): number | null => {
    const elapsedSeconds: number = (next.at.getTime() - previous.at.getTime()) / 1000;
    const cpuSeconds: number = (next.sys + next.user) - (previous.sys + previous.user);

    if (elapsedSeconds <= 0 || cpuSeconds < 0) {
        return null;
    }

    return (cpuSeconds / elapsedSeconds) * 100;
};

const formatLabel = (
    at: Date,
): string => at.toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
});

/**
 * Memory (MB) and CPU (% of one core) series for one instance. The CPU point
 * at a sample is the average since the sample before it.
 */
export const buildLoadCharts = (
    samples: IDragonflyLoadSample[],
    instance: TDragonflyInstance,
): ILoadCharts => {
    const own: ICpuSample[] = [];
    const labels: string[] = [];
    const memory: number[] = [];
    const cpu: number[] = [];

    for (const sample of samples) {
        if (sample.instance !== instance) {
            continue;
        }

        const next: ICpuSample = {
            sys: sample.cpuSysSeconds,
            user: sample.cpuUserSeconds,
            at: new Date(sample.sampledAt),
        };
        const previous: ICpuSample | undefined = own.at(-1);
        own.push(next);

        if (!previous) {
            continue;
        }

        labels.push(formatLabel(next.at));
        memory.push(sample.memoryUsedBytes / (1024 * 1024));
        cpu.push(cpuPercent(previous, next) ?? 0);
    }

    return {
        labels,
        memory: [{
            label: 'Memory used (MB)',
            data: memory,
            borderColor: '#6366f1',
            backgroundColor: 'rgba(99, 102, 241, 0.08)',
        }],
        cpu: [{
            label: 'CPU (% of one core)',
            data: cpu,
            borderColor: '#f59e0b',
            backgroundColor: 'rgba(245, 158, 11, 0.08)',
        }],
    };
};
