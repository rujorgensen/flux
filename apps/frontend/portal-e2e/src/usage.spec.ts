import { expect, test } from '@playwright/test';

// FLUX-64, FLUX-71. A stub session, network and API answer; the overview must show what the API gives.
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

test('the overview shows the transfer allowance and the storage quota', async ({ page }) => {
	let reads: number = 0;

	await page.route('**/api/networks/net-e2e/usage', (route) => {
		reads++;

		return route.fulfill({
			json: {
				month: '2026-12',
				transfer: { broadcastBytes: 2_500_000_000, cacheBytes: 300_000_000, limitBytes: 10_000_000_000 },
				storage: { usedBytes: 742_000_000, limitBytes: 1_000_000_000, cacheKeys: [], collections: [] },
			},
		});
	});

	await page.goto('/');

	const usage = page.getByRole('region', { name: 'Usage' });
	await expect(usage).toContainText('2.8 GB of 10.0 GB', { timeout: 15_000 });
	await expect(usage).toContainText('Broadcast egress');
	await expect(usage).toContainText('2.5 GB');
	await expect(usage).toContainText('300.0 MB');
	await expect(usage).toContainText('742.0 MB of 1.0 GB');
	await expect(usage).toContainText('Spark plan');
	expect(reads).toBe(1);

	// The plan link opens Billing.
	await usage.getByRole('link', { name: 'Compare plans' }).click();
	await expect(page).toHaveURL(/\/settings\/billing$/);
});

test('the overview says so when the usage read fails', async ({ page }) => {
	await page.route('**/api/networks/net-e2e/usage', (route) => route.fulfill({ status: 500, json: {} }));

	await page.goto('/');
	await expect(page.getByRole('region', { name: 'Usage' }).getByRole('alert')).toContainText('The usage could not be read.', { timeout: 15_000 });
});
