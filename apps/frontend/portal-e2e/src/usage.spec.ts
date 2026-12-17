import { expect, test } from '@playwright/test';

// FLUX-64, FLUX-71. A stub session, network and API answer; the page must show what the API gives.
test.beforeEach(async ({ page }) => {
	await page.route('**/api/auth/get-session**', (route) =>
		route.fulfill({
			json: {
				session: { id: 's', userId: 'u', token: 't', expiresAt: '2099-01-01T00:00:00.000Z' },
				user: { id: 'u', name: 'E2E', email: 'e2e@example.test', emailVerified: true },
			},
		}));
	await page.route('**/api/auth/config', (route) => route.fulfill({ json: { isSelfHosted: false } }));
	await page.route('**/api/networks', (route) =>
		route.fulfill({
			json: [{ id: 'net-e2e', alias: 'E2E', subscription: 'free', users: [{ userId: 'u', role: 'owner' }] }],
		}));
});

test('Usage shows the transfer allowance, the storage quota and each collection', async ({ page }) => {
	let reads: number = 0;

	await page.route('**/api/networks/net-e2e/usage', (route) => {
		reads++;

		return route.fulfill({
			json: {
				month: '2026-12',
				transfer: { broadcastBytes: 2_500_000_000, cacheBytes: 300_000_000, limitBytes: 10_000_000_000 },
				storage: {
					usedBytes: 742_000_000,
					limitBytes: 1_000_000_000,
					cacheKeys: [{ name: 'feeder-config', bytes: 412_000 }],
					collections: [{ name: 'feeding-log', bytes: 640_000_000 }],
				},
			},
		});
	});

	// The link in the side menu opens the page.
	await page.goto('/dashboard/broadcasts');
	await page.getByRole('link', { name: 'Usage' }).click();
	await expect(page).toHaveURL(/\/dashboard\/usage$/);

	const transfer = page.getByRole('region', { name: 'Transfer this month' });
	await expect(transfer).toContainText('2.8 GB of 10.0 GB', { timeout: 15_000 });
	await expect(transfer).toContainText('Broadcast egress');
	await expect(transfer).toContainText('2.5 GB');
	await expect(transfer).toContainText('300.0 MB');

	const storage = page.getByRole('region', { name: 'Storage' });
	await expect(storage).toContainText('742.0 MB of 1.0 GB');
	await expect(storage.getByRole('table', { name: 'Synchronized collections' }).getByRole('row', { name: /feeding-log 640\.0 MB 64 %/ })).toBeVisible();
	await expect(storage.getByRole('table', { name: 'Live Cache keys' }).getByRole('row', { name: /feeder-config 412\.0 kB < 0\.1 %/ })).toBeVisible();
	await expect(page.getByText('The limits come from the Spark plan.')).toBeVisible();
	expect(reads).toBe(1);
});

test('Usage teaches the empty state, and says so when the read fails', async ({ page }) => {
	await page.route('**/api/networks/net-e2e/usage', (route) =>
		route.fulfill({
			json: {
				month: '2026-12',
				transfer: { broadcastBytes: 0, cacheBytes: 0 },
				storage: { usedBytes: 0, cacheKeys: [], collections: [] },
			},
		}));

	await page.goto('/dashboard/usage');
	await expect(page.getByText('No collection holds data yet.')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByRole('region', { name: 'Storage' })).toContainText('0 B, no limit');

	await page.route('**/api/networks/net-e2e/usage', (route) => route.fulfill({ status: 500, json: {} }));
	await page.reload();
	await expect(page.getByRole('alert')).toContainText('The usage could not be read.', { timeout: 15_000 });
});
