import {
	ChangeDetectionStrategy,
	Component,
	signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { type Observable, combineLatest, map } from 'rxjs';
import { RouterLink } from '@angular/router';
import type { TNetworkId_S } from '@flux/shared/types';
import { DashboardComponent } from '../../components/dashboard/dashboard.component';
import {
	type IChartDataset,
	ChartComponent,
} from '../../components/chart/chart.component';
import { NetworksService } from '../../_services/networks.service';
import {
	DashboardHistoryService,
	type IHistoryDataPoint,
} from '../../_services/dashboard-history/dashboard-history.service';
import { NetworkIdComponent } from '../../components/network-id/network-id.component';
import { FluxDomainComponent, resolveFluxDomain } from '../../components/flux-domain/flux-domain.component';
import { NetworkStatsService } from '../../_services/sidebar-counts/sidebar-counts.service';
import { type TPortalBroadcasts, BroadcastsService, formatBytes } from '../../_services/broadcasts.service';
import { UsageMeterComponent } from '../../components/usage-meter/usage-meter.component';
import type { INetwork_S } from '@flux/shared/features/networks';
import { type TUsageState, UsageService } from '../../_services/usage.service';
import { InstanceService } from '../../_services/instance.service';

// The names the Billing page shows for each subscription.
const PLAN_NAMES: Record<INetwork_S['subscription'], string> = {
	free: 'Spark',
	medium: 'Surge',
	high: 'Storm',
};

interface IChartConfig {
	labels: string[];
	datasets: IChartDataset[];
	currentValue: number;
}

export const buildChartConfig = (
	history: IHistoryDataPoint[],
	liveCount: number | null,
	label: string,
	borderColor: string,
	backgroundColor: string,
): IChartConfig => {
	const currentValue: number = liveCount ?? (history.length > 0 ? history[history.length - 1].value : 0);
	const chartPoints: IHistoryDataPoint[] = history.length > 0
		? history.map((point, index) => ({
			...point,
			value: index === history.length - 1
				? currentValue
				: point.value,
		}))
		: (liveCount === null
			? []
			: [
				{
					label: 'Now',
					value: currentValue,
				},
			]);

	return {
		labels: chartPoints.map((point) => point.label),
		datasets: [
			{
				label,
				data: chartPoints.map((point) => point.value),
				borderColor,
				backgroundColor,
			},
		] as IChartDataset[],
		currentValue,
	};
};

@Component({
	selector: 'app-dashboard-home',
	imports: [
		CommonModule,
		DashboardComponent,
		ChartComponent,
		NetworkIdComponent,
		FluxDomainComponent,
		UsageMeterComponent,
		RouterLink,
	],
	templateUrl: './dashboard-home.component.html',
	styleUrls: ['./dashboard-home.component.css'],
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DashboardHomePageComponent {

	private readonly resolvedDomain = resolveFluxDomain(
		typeof window !== 'undefined'
			? window.location
			: undefined,
	);

	protected readonly networkCode = signal<string | null>(null);
	protected readonly networkId$;
	protected readonly shouldShowDomain = this.resolvedDomain.isVisible;

	protected readonly agentChartConfig$;
	protected readonly authorityChartConfig$;
	protected readonly channelChartConfig$;
	protected readonly totalDataUsage$;
	protected readonly broadcasts$: Observable<TPortalBroadcasts | null>;
	protected readonly liveBroadcastCount$: Observable<number | null>;
	protected readonly usage$: Observable<TUsageState>;
	protected readonly plan$: Observable<string | null>;
	protected readonly selfHosted$: Observable<boolean>;
	protected readonly bytes: (n: number) => string = formatBytes;

	constructor(
		private readonly networksService: NetworksService,
		private readonly dashboardHistoryService: DashboardHistoryService,
		private readonly sidebarCountsService: NetworkStatsService,
		broadcastsService: BroadcastsService,
		usageService: UsageService,
		instanceService: InstanceService,
	) {
		this.networkId$ = this.networksService
			.selectedNetwork$
			.pipe(
				map((n) => (n?.id as (TNetworkId_S | null)) ?? null),
			);

		this.agentChartConfig$ = combineLatest([
			this.dashboardHistoryService.agentHistory$,
			this.sidebarCountsService.agentCount$$,
		]).pipe(
			map(([history, liveCount]) =>
				buildChartConfig(
					history,
					liveCount.count,
					'Agents',
					'#6366f1',
					'rgba(99, 102, 241, 0.08)',
				),
			),
		);

		this.authorityChartConfig$ = combineLatest([
			this.dashboardHistoryService.authorityHistory$,
			this.sidebarCountsService.authorityCount$$,
		]).pipe(
			map(([history, liveCount]) =>
				buildChartConfig(
					history,
					liveCount.count,
					'Authorities',
					'#10b981',
					'rgba(16, 185, 129, 0.08)',
				),
			),
		);

		this.channelChartConfig$ = combineLatest([
			this.dashboardHistoryService.channelHistory$,
			this.sidebarCountsService.channelCount$$,
		]).pipe(
			map(([history, liveCount]) =>
				buildChartConfig(
					history,
					liveCount.count,
					'Channels',
					'#f59e0b',
					'rgba(245, 158, 11, 0.08)',
				),
			),
		);

		this.totalDataUsage$ = this.sidebarCountsService.totalDataUsage$$;
		this.broadcasts$ = broadcastsService.broadcasts$;
		this.liveBroadcastCount$ = broadcastsService.liveCount$;
		this.usage$ = usageService.usage$;
		this.selfHosted$ = instanceService.selfHosted$;
		this.plan$ = this.networksService.selectedNetwork$.pipe(
			map((network: INetwork_S | null): string | null => network && PLAN_NAMES[network.subscription]),
		);
	}

	/** `2026-12` as "December 2026". */
	protected monthName(
		month: string,
	): string {
		return new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
	}

}
