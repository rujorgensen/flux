import { describe, expect, it } from 'bun:test';
import type { ESubscriptionType } from '@prisma-types/flux';
import { BroadcastLimitsService } from './broadcast-limits.service';

/** One service with stub deps, on the given deployment mode. */
const setup = (selfHosted: boolean): { service: BroadcastLimitsService; written: { networkId: string; limits: unknown; }[]; } => {
	const written: { networkId: string; limits: unknown; }[] = [];

	const service: BroadcastLimitsService = new BroadcastLimitsService(
		{
			readAllSubscriptionTypes: (): Promise<{ id: string; subscriptionType: ESubscriptionType; }[]> =>
				Promise.resolve([
					{ id: 'free-net', subscriptionType: 'FREE' },
					{ id: 'high-net', subscriptionType: 'HIGH' },
				]),
		} as never,
		{
			writeLimits: (networkId: string, limits: unknown): Promise<void> => {
				written.push({ networkId, limits });

				return Promise.resolve();
			},
		} as never,
		selfHosted,
	);

	return { service, written };
};

describe('BroadcastLimitsService', () => {
	it('clears the limits of every network on a self-hosted instance, so the Relay enforces none', async () => {
		const { service, written } = setup(true);

		await service.syncAll();

		expect(written).toEqual([
			{ networkId: 'free-net', limits: {} },
			{ networkId: 'high-net', limits: {} },
		]);
	});

	it('writes the limits of each subscription on the SaaS', async () => {
		const { service, written } = setup(false);

		await service.syncAll();

		expect(written.find((entry) => entry.networkId === 'free-net')?.limits).toEqual({
			liveBroadcasts: 2,
			receiversPerBroadcast: 5,
			ingestKbps: 4_000,
			transferBytesPerMonth: 10_000_000_000,
		});
		expect(written.find((entry) => entry.networkId === 'high-net')?.limits).toEqual({
			liveBroadcasts: 50,
			receiversPerBroadcast: 100,
			ingestKbps: 16_000,
			transferBytesPerMonth: 2_000_000_000_000,
		});
	});
});
