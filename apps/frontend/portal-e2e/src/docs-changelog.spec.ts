import { expect, test } from '@playwright/test';

// The docs pages sit behind the auth guard. A stub session and network let the test open them without a real login.
test.beforeEach(async ({ page, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await page.route('**/api/auth/get-session**', (route) =>
		route.fulfill({
			json: {
				session: { id: 's', userId: 'u', token: 't', expiresAt: '2099-01-01T00:00:00.000Z' },
				user: { id: 'u', name: 'E2E', email: 'e2e@example.test', emailVerified: true },
			},
		}));
	// Without a network, the layout sends the user to /no-network, also from the docs
	await page.route('**/api/networks', (route) =>
		route.fulfill({
			json: [{ id: 'net-e2e', alias: 'E2E', subscription: 'free', users: [{ userId: 'u', role: 'owner' }] }],
		}));
});

test('Changelog lists the 2026 releases and the initial release', async ({ page }) => {
	await page.goto('/docs/changelog');

	await expect(page.getByRole('heading', { name: 'Changelog', exact: true })).toBeVisible({ timeout: 15_000 });
	await expect(page.getByText('v0.0.54')).toBeVisible();
	await expect(page.getByText('An Authority sees and controls the Agent sessions of a Network')).toBeVisible();
	await expect(page.getByText('Broadcasts: live video and audio over the Media Relay')).toBeVisible();
	await expect(page.getByText('A Receiver on the LAN of the sender gets the Frames directly')).toBeVisible();
	await expect(page.getByText('v0.1.0')).toBeVisible();
	await page.waitForTimeout(1_000); // the no-network redirect, if any, comes after the first render
	await expect(page).toHaveURL(/\/docs\/changelog$/);
});
