import { describe, expect, it } from 'vitest';
import {
    type IDragonflyLoadSample,
    buildLoadCharts,
    cpuPercent,
} from './dragonfly-load.fn';

describe('cpuPercent', () => {
    it('gives percent of one core from cumulative CPU seconds', () => {
        expect(cpuPercent(
            { sys: 200, user: 245, at: new Date(0) },
            { sys: 201, user: 246, at: new Date(4_000) },
        )).toBe(50);
    });

    it('gives null after a restart or without elapsed time', () => {
        expect(cpuPercent(
            { sys: 200, user: 245, at: new Date(0) },
            { sys: 1, user: 1, at: new Date(4_000) },
        )).toBeNull();
        expect(cpuPercent(
            { sys: 1, user: 1, at: new Date(0) },
            { sys: 2, user: 2, at: new Date(0) },
        )).toBeNull();
    });
});

describe('buildLoadCharts', () => {
    const sample = (
        instance: 'portal' | 'mesh',
        minute: number,
        cpuSeconds: number,
    ): IDragonflyLoadSample => ({
        instance,
        memoryUsedBytes: 2 * 1024 * 1024,
        cpuSysSeconds: cpuSeconds,
        cpuUserSeconds: 0,
        sampledAt: new Date(minute * 60_000).toISOString(),
    });

    it('builds one point per interval, for the given instance only', () => {
        const charts = buildLoadCharts([
            sample('mesh', 0, 0),
            sample('portal', 0, 0),
            sample('mesh', 5, 30),
            sample('mesh', 10, 30),
        ], 'mesh');

        expect(charts.labels.length).toBe(2);
        expect(charts.memory[0].data).toEqual([2, 2]);
        expect(charts.cpu[0].data).toEqual([10, 0]);
    });
});
