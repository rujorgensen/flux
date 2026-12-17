import { Component, input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { DashboardComponent } from '../../components/dashboard/dashboard.component';
import { ChartComponent } from '../../components/chart/chart.component';
import { NetworkIdComponent } from '../../components/network-id/network-id.component';
import { FluxDomainComponent } from '../../components/flux-domain/flux-domain.component';
import { NetworksService } from '../../_services/networks.service';
import { DashboardHistoryService } from '../../_services/dashboard-history/dashboard-history.service';
import { buildChartConfig, DashboardHomePageComponent } from './dashboard-home.component';
import { NetworkStatsService } from '$lib/app/_services/sidebar-counts/sidebar-counts.service';
import { BroadcastsService } from '$lib/app/_services/broadcasts.service';
import { provideRouter } from '@angular/router';
import { UsageService } from '$lib/app/_services/usage.service';
import { InstanceService } from '$lib/app/_services/instance.service';

describe('buildChartConfig', () => {
	it('should plot the live count as the latest chart value', () => {
		const config = buildChartConfig(
			[
				{ label: '08:00', value: 12 },
				{ label: 'Now', value: 1_248 },
			],
			60,
			'Agents',
			'#6366f1',
			'rgba(99, 102, 241, 0.08)',
		);

		expect(config.currentValue).toBe(60);
		expect(config.labels).toEqual(['08:00', 'Now']);
		expect(config.datasets[0].data).toEqual([12, 60]);
	});

	it('should render a current point when only live data exists', () => {
		const config = buildChartConfig(
			[],
			0,
			'Agents',
			'#6366f1',
			'rgba(99, 102, 241, 0.08)',
		);

		expect(config.currentValue).toBe(0);
		expect(config.labels).toEqual(['Now']);
		expect(config.datasets[0].data).toEqual([0]);
	});
});

@Component({
	selector: 'app-dashboard',
	template: '<ng-content />',
})
class StubDashboardComponent {}

@Component({
	selector: 'app-chart',
	template: '',
})
class StubChartComponent {

	public readonly labels = input<string[]>([]);
	public readonly datasets = input<unknown[]>([]);

}

@Component({
	selector: 'app-network-id',
	template: '<div>network-id-stub</div>',
})
class StubNetworkIdComponent {

	public readonly networkId = input.required<string>();

}

@Component({
	selector: 'app-flux-domain',
	template: '<div>flux-domain-stub</div>',
})
class StubFluxDomainComponent {}

describe('DashboardHomePageComponent', () => {
	beforeEach(async () => {
		await TestBed.configureTestingModule({
			imports: [DashboardHomePageComponent],
			providers: [
				{
					provide: NetworksService,
					useValue: {
						selectedNetwork$: of({ id: 'network-1', subscription: 'free' }),
					},
				},
				{
					provide: DashboardHistoryService,
					useValue: {
						agentHistory$: of([]),
						authorityHistory$: of([]),
						channelHistory$: of([]),
					},
				},
				{
					provide: NetworkStatsService,
					useValue: {
						agentCount$$: of({ count: 7 }),
						authorityCount$$: of({ count: 5 }),
						channelCount$$: of({ count: 3 }),
						totalDataUsage$$: of(0),
					},
				},
				{
					provide: BroadcastsService,
					useValue: {
						broadcasts$: of({
							broadcasts: [],
							usage: {
								month: '2026-12',
								egressBytes: 141_000_000,
								receiverSeconds: 0,
								cacheByteSeconds: 0,
								egressBytesByBroadcast: {},
							},
							limits: {
								liveBroadcasts: 2,
								transferBytesPerMonth: 10_000_000_000,
							},
						}),
						liveCount$: of(1),
					},
				},
				{
					provide: UsageService,
					useValue: {
						usage$: of({
							status: 'ready',
							usage: {
								month: '2026-12',
								transfer: { broadcastBytes: 2_500_000_000, cacheBytes: 300_000_000, limitBytes: 10_000_000_000 },
								storage: { usedBytes: 742_000_000, limitBytes: 1_000_000_000, cacheKeys: [], collections: [] },
							},
						}),
					},
				},
				{
					provide: InstanceService,
					useValue: {
						selfHosted$: of(false),
					},
				},
				provideRouter([]),
			],
		})
			.overrideComponent(DashboardHomePageComponent, {
				remove: {
					imports: [
						DashboardComponent,
						ChartComponent,
						NetworkIdComponent,
						FluxDomainComponent,
					],
				},
				add: {
					imports: [
						StubDashboardComponent,
						StubChartComponent,
						StubNetworkIdComponent,
						StubFluxDomainComponent,
					],
				},
			})
			.compileComponents();
	});

	it('should show the server domain in the dashboard overview panel', async () => {
		const fixture = TestBed.createComponent(DashboardHomePageComponent);
		fixture.detectChanges();
		await fixture.whenStable();
		fixture.detectChanges();

		const text: string = fixture.nativeElement.textContent;

		expect(text).toContain('Network ID');
		expect(text).toContain('Server');
		expect(text).toContain('flux-domain-stub');
	});

	it('should prefer live sidebar counts for the chart badges', async () => {
		const fixture = TestBed.createComponent(DashboardHomePageComponent);
		fixture.detectChanges();
		await fixture.whenStable();
		fixture.detectChanges();

		const text: string = fixture.nativeElement.textContent;

		expect(text).toContain('7 now');
		expect(text).toContain('5 now');
		expect(text).toContain('3 now');
	});

	it('should show the live Broadcasts and the Relay egress against the month quota', async () => {
		const fixture = TestBed.createComponent(DashboardHomePageComponent);
		fixture.detectChanges();
		await fixture.whenStable();
		fixture.detectChanges();

		const text: string = fixture.nativeElement.textContent;
		const egress: HTMLElement | undefined = [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>('app-usage-meter')].find((el: HTMLElement) => el.textContent.includes('Relay egress'));
		const meter: HTMLMeterElement | null | undefined = egress?.querySelector('meter');

		expect(text).toContain('1 live');
		expect(text).toContain('141.0 MB of 10.0 GB');
		expect(text).toContain('1 of 2');
		expect(meter?.value).toBe(141_000_000);
		expect(meter?.max).toBe(10_000_000_000);
	});

	it('should show the transfer allowance and the storage quota in the Usage panel', async () => {
		const fixture = TestBed.createComponent(DashboardHomePageComponent);
		fixture.detectChanges();
		await fixture.whenStable();
		fixture.detectChanges();

		const panel: HTMLElement | null = (fixture.nativeElement as HTMLElement).querySelector('[aria-labelledby="usage-heading"]');
		const text: string = panel?.textContent ?? '';

		expect(text).toContain('Spark plan');
		expect(text).toContain('December 2026');
		expect(text).toContain('2.8 GB of 10.0 GB');
		expect(text).toContain('2.5 GB');
		expect(text).toContain('300.0 MB');
		expect(text).toContain('742.0 MB of 1.0 GB');
	});
});
