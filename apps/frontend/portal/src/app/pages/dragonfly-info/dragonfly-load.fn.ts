import type { IChartDataset } from '../../components/chart/chart.component';

export type TDragonflyInstance = 'portal' | 'mesh' | 'cache';

/** In the order of the page. The colors are safe for color-blind readers next to each other. */
export const INSTANCES: readonly { instance: TDragonflyInstance; label: string; color: string; }[] = [
	{ instance: 'mesh', label: 'Mesh', color: '#257de0' },
	{ instance: 'cache', label: 'Cache', color: '#f47230' },
	{ instance: 'portal', label: 'Portal', color: '#00b894' },
];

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

	if ((elapsedSeconds <= 0) || (cpuSeconds < 0)) {
		return null;
	}

	return (cpuSeconds / elapsedSeconds) * 100;
};

const formatLabel = (
	at: Date,
): string =>
	at.toLocaleString(undefined, {
		weekday: 'short',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	});

/**
 * Memory (MB) and CPU (% of one core), with one line for each instance. The CPU
 * point at a sample is the average since the sample before it. An instance with
 * no sample at a time leaves a gap.
 */
export const buildLoadCharts = (
	samples: IDragonflyLoadSample[],
): ILoadCharts => {
	const times: number[] = [...new Set(samples.map((sample) => new Date(sample.sampledAt).getTime()))]
		.sort((a, b) => a - b);

	const lines = INSTANCES
		.map(({ instance, label, color }) => {
			const byTime: Map<number, IDragonflyLoadSample> = new Map(
				samples
					.filter((sample) => sample.instance === instance)
					.map((sample) => [new Date(sample.sampledAt).getTime(), sample]),
			);
			const memory: (number | null)[] = [];
			const cpu: (number | null)[] = [];
			let previous: ICpuSample | undefined;

			for (const time of times) {
				const sample: IDragonflyLoadSample | undefined = byTime.get(time);
				const next: ICpuSample | undefined = sample && { sys: sample.cpuSysSeconds, user: sample.cpuUserSeconds, at: new Date(time) };

				memory.push(sample ? sample.memoryUsedBytes / (1024 * 1024) : null);
				cpu.push(previous && next ? cpuPercent(previous, next) : null);
				previous = next ?? previous;
			}

			return { label, borderColor: color, memory, cpu, isEmpty: byTime.size === 0 };
		})
		.filter(({ isEmpty }) => !isEmpty);

	return {
		labels: times.map((time) => formatLabel(new Date(time))),
		memory: lines.map(({ label, borderColor, memory }) => ({ label, borderColor, data: memory })),
		cpu: lines.map(({ label, borderColor, cpu }) => ({ label, borderColor, data: cpu })),
	};
};
