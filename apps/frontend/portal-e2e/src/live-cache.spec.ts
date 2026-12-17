import { expect, test } from '@playwright/test';

// FLUX-76. A stub session, network and API answer; the Live Cache page must show what the API gives.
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
	await page.route('**/api/networks/net-e2e/usage', (route) =>
		route.fulfill({
			json: {
				month: '2026-12',
				transfer: { broadcastBytes: 0, cacheBytes: 0, limitBytes: 10_000_000_000 },
				storage: {
					usedBytes: 2_500_000,
					limitBytes: 1_000_000_000,
					cacheKeys: [
						{ name: 'sensor', bytes: 1_500, subscribers: 1_204, writers: 2 },
						{ name: 'idle', bytes: 0, subscribers: 1, writers: 0 },
					],
					collections: [{ name: 'todos', bytes: 2_498_500, handles: 3 }],
				},
			},
		}));
});

test('the sidebar opens the Live Cache page, which shows each key and collection with its listeners', async ({ page }) => {
	await page.goto('/');
	await page.getByRole('link', { name: 'Live Cache' }).click();
	await expect(page).toHaveURL(/\/dashboard\/live-cache$/);

	const counts = page.getByRole('region', { name: 'Live Cache and collections of the network' });
	await expect(counts).toContainText(/Live Cache keys\s*2/, { timeout: 15_000 });
	await expect(counts).toContainText(/Synchronized collections\s*1/);

	const keys = page.getByRole('table', { name: 'Live Cache keys' });
	await expect(keys.getByRole('row', { name: /sensor/ })).toContainText('1.5 kB');
	await expect(keys.getByRole('row', { name: /sensor/ })).toContainText('1,204');
	await expect(keys.getByRole('row', { name: /idle/ })).toBeVisible();

	const collections = page.getByRole('table', { name: 'Synchronized collections' });
	await expect(collections.getByRole('row', { name: /todos/ })).toContainText('3');
});
