import {
	ChangeDetectionStrategy,
	Component,
	signal,
} from '@angular/core';
import { CommonModule, DecimalPipe } from '@angular/common';
import { FluxNetworkChannel } from '@persistica/flux-agent';
import { FluxStatusAgentService } from '$lib/app/_services/flux/flux-status.agent.service';
import { api } from '$lib/app/_services/api/api';
import { type Observable, from, map, switchMap, timer } from 'rxjs';
import { ChartComponent } from '../../components/chart/chart.component';
import {
	type ILoadCharts,
	type IDragonflyLoadSample,
	type TDragonflyInstance,
	buildLoadCharts,
	cpuPercent,
} from './dragonfly-load.fn';

/** In the order of the page. */
const INSTANCES: readonly { instance: TDragonflyInstance; label: string; }[] = [
	{ instance: 'mesh', label: 'Mesh DragonFly' },
	{ instance: 'cache', label: 'Cache DragonFly' },
	{ instance: 'portal', label: 'Portal DragonFly' },
];

const LOAD_HISTORY_REFRESH_MS: number = 5 * 60 * 1000;

type TDragonflyStatus = {
	label: string;
	instance: TDragonflyInstance;
	/** CPU usage since the previous status, in percent of one core. */
	cpuPercent: number | null;
	url: string;
	memory: {
		used: number;
		max: number;
		usageRatio: number | null;
		overThreshold: boolean;
	};
	cpu: {
		sys: string | number | undefined;
		user: string | number | undefined;
		sysChildren: string | number | undefined;
		userChildren: string | number | undefined;
	};
	stats: {
		evictedKeys: string | number | undefined;
		expiredKeys: string | number | undefined;
		keyspaceHits: string | number | undefined;
		keyspaceMisses: string | number | undefined;
		rejectedConnections: string | number | undefined;
	};
	clients: {
		connected: string | number | undefined;
		blocked: string | number | undefined;
	};
	keyspace: unknown;
	latency: Array<{
		event: string;
		lastTimestamp: number;
		latencyMs: number;
		samples: number;
	}>;
	updatedAt: Date;
};

@Component({
	selector: 'app-dragonfly-info',
	imports: [
		// * Modules
		CommonModule,
		// * Pipes
		DecimalPipe,
		// * Components
		ChartComponent,
	],
	templateUrl: './dragonfly-info.component.html',
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DragonflyInfoPageComponent {

	protected readonly statuses = signal<TDragonflyStatus[] | null>(null);
	protected readonly error = signal<string | null>(null);
	protected readonly loadCharts$: Observable<Record<TDragonflyInstance, ILoadCharts> | null>;

	private readonly _latest: Partial<Record<TDragonflyInstance, TDragonflyStatus>> = {};

	constructor(
		private readonly _fluxStatusAgentService: FluxStatusAgentService,
	) {
		this.loadCharts$ = timer(0, LOAD_HISTORY_REFRESH_MS)
			.pipe(
				switchMap(() => from(api.api.admin.dragonfly['load-history'].get())),
				map((response) => {
					if (!response.data) {
						return null;
					}

					const samples: IDragonflyLoadSample[] = response.data as IDragonflyLoadSample[];

					return {
						portal: buildLoadCharts(samples, 'portal'),
						mesh: buildLoadCharts(samples, 'mesh'),
						cache: buildLoadCharts(samples, 'cache'),
					};
				}),
			);

		// A page that only ever spins looks identical whether the mesh is down, the
		// channel join was denied, or nothing is publishing. Say which it is.
		const noStatusTimeout = setTimeout(() => {
			if (!this.statuses()) {
				this.error.set('No DragonFly status received. The portal backend may not be reachable, or it is not publishing on the redis-status channels.');
			}
		}, 10_000);

		this._fluxStatusAgentService
			.connect()
			.then(async (connection) => {
				console.log('Connected to Flux network with agent ID:', connection);

				for (const { instance, label } of INSTANCES) {
					const channel: FluxNetworkChannel = await connection
						.joinChannel(`protected-${instance}-redis-status`);

					channel
						.onPublish((message) => {
							this._latest[instance] = this._withCpuPercent(
								this._latest[instance],
								{
									label,
									instance,
									...JSON.parse(message as string),
								} as TDragonflyStatus,
							);
							this._publishStatuses();
						});
				}
			})
			.catch((error: unknown) => {
				console.error('Failed to connect to Flux network:', error);

				clearTimeout(noStatusTimeout);
				this.error.set(`Could not subscribe to the DragonFly status channels: ${error instanceof Error ? error.message : String(error)}`);
			})
			;
	}

	/**
	 * DragonFly reports CPU as cumulative seconds. Derive a rate from the
	 * difference to the previous status of the same instance.
	 */
	private _withCpuPercent(
		previous: TDragonflyStatus | undefined,
		next: TDragonflyStatus,
	): TDragonflyStatus {
		return {
			...next,
			cpuPercent: previous
				? cpuPercent(
					{ sys: Number(previous.cpu.sys), user: Number(previous.cpu.user), at: new Date(previous.updatedAt) },
					{ sys: Number(next.cpu.sys), user: Number(next.cpu.user), at: new Date(next.updatedAt) },
				)
				: null,
		};
	}

	/**
	 * Push whichever statuses have arrived so far. In self-hosted setups only
	 * some of the channels may ever publish, so we must not wait for all.
	 */
	private _publishStatuses(
	): void {
		const statuses: TDragonflyStatus[] = INSTANCES
			.map(({ instance }) => this._latest[instance])
			.filter((status): status is TDragonflyStatus => status !== undefined);

		if (statuses.length > 0) {
			this.statuses.set(statuses);
			this.error.set(null);
		}
	}

	protected formatBytes(
		bytes: number | string | undefined,
	): string {
		const n = Number(bytes);

		if (!bytes || Number.isNaN(n)) {
			return 'N/A';
		}

		const units = ['B', 'KB', 'MB', 'GB'];
		let value = n;
		let unitIndex = 0;

		while ((value >= 1024) && (unitIndex < units.length - 1)) {
			value /= 1024;
			unitIndex++;
		}

		return `${value.toFixed(1)} ${units[unitIndex]}`;
	}

}
