import { expect, test } from '@playwright/test';

// FLUX-29. A stub session, network and API answer; the page must show what the API gives and poll it.
const stats = {
	networkId: 'net-e2e',
	broadcast: 'barn-cam',
	at: '2026-12-14T12:00:00.000Z',
	broadcaster: { address: 'm/1/camera', path: 'webrtc', mainDropped: true, tracks: { main: { codec: 'avc1.640028', kbps: 2_000, fps: 25 }, audio: { codec: 'opus', kbps: 32, fps: 50 } } },
	receivers: [{ address: 'm/1/viewer', path: 'websocket', track: 'sub', kbps: 450, dropped: 7 }],
	egressBytes: 1_000,
	receiverSeconds: 5,
	cacheByteSeconds: 0,
};

test.beforeEach(async ({ page }) => {
	await page.route('**/api/auth/get-session**', (route) =>
		route.fulfill({
			json: {
				session: { id: 's', userId: 'u', token: 't', expiresAt: '2099-01-01T00:00:00.000Z' },
				user: { id: 'u', name: 'E2E', email: 'e2e@example.test', emailVerified: true },
			},
		}));
	await page.route('**/api/networks', (route) =>
		route.fulfill({
			json: [{ id: 'net-e2e', alias: 'E2E', subscription: 'free', users: [{ userId: 'u', role: 'owner' }] }],
		}));
});

test('Broadcasts shows the sender, the receivers and the usage, and polls the API', async ({ page }) => {
	let calls: number = 0;
	await page.route('**/api/networks/net-e2e/broadcasts', (route) => {
		calls++;
		return route.fulfill({
			json: {
				broadcasts: [
					{ name: 'barn-cam', createdAt: '2026-12-01T00:00:00.000Z', broadcaster: 'm/1/camera', receivers: 1, stats },
					{ name: 'gate-cam', createdAt: '2026-12-01T00:00:00.000Z', receivers: 0, stats: null },
				],
				usage: { month: '2026-12', egressBytes: 2_500_000_000, receiverSeconds: 7_200, cacheByteSeconds: 0, egressBytesByBroadcast: { 'barn-cam': 2_500_000_000 } },
				limits: { liveBroadcasts: 2, receiversPerBroadcast: 5, ingestKbps: 4_000, transferBytesPerMonth: 10_000_000_000 },
			},
		});
	});

	await page.goto('/dashboard/broadcasts');

	const barn = page.getByRole('article', { name: /barn-cam/ });
	await expect(barn).toBeVisible({ timeout: 15_000 });
	await expect(barn.getByText('Live')).toBeVisible();
	await expect(barn.getByRole('row', { name: /main avc1\.640028 2,000 kbit\/s of 4,000 25 fps/ })).toBeVisible();
	await expect(barn.getByRole('row', { name: /m\/1\/viewer websocket sub 450 kbit\/s 7/ })).toBeVisible();
	await expect(page.getByRole('article', { name: /gate-cam/ }).getByText('Offline')).toBeVisible();
	await expect(page.getByText('2.5 GB').first()).toBeVisible();
	await expect(page.getByText('120', { exact: true })).toBeVisible();
	await expect(page.getByLabel('Broadcast limits')).toContainText('Live Broadcasts');
	await expect(page.getByLabel('Broadcast limits')).toContainText('1 of 2');
	await expect(page.getByLabel('Broadcast limits')).toContainText('Relay egress, 2026-12');
	await expect(page.getByLabel('Broadcast limits')).toContainText('2.5 GB of 10.0 GB');
	await expect(barn.getByRole('status')).toContainText('over the ingest limit');

	// A second request after the 5 s poll interval.
	await expect.poll(() => calls, { timeout: 12_000 }).toBeGreaterThanOrEqual(2);
});

test('FLUX-51: delete an offline Broadcast by hand; a live one has no delete', async ({ page }) => {
	const barn = { name: 'barn-cam', createdAt: '2026-12-01T00:00:00.000Z', broadcaster: 'm/1/camera', receivers: 1, stats };
	let gateGone: boolean = false;
	let deletes: number = 0;

	await page.route('**/api/networks/net-e2e/broadcasts', (route) =>
		route.fulfill({
			json: {
				broadcasts: [
					barn,
					...(gateGone ? [] : [{ name: 'gate-cam', createdAt: '2026-12-01T00:00:00.000Z', receivers: 0, stats: null }]),
				],
				usage: { month: '2026-12', egressBytes: 0, receiverSeconds: 0, cacheByteSeconds: 0, egressBytesByBroadcast: {} },
				limits: {},
			},
		}));

	await page.route('**/api/networks/net-e2e/broadcasts/gate-cam', (route) => {
		if (route.request().method() === 'DELETE') {
			deletes++;
			gateGone = true;

			return route.fulfill({ status: 204 });
		}

		return route.fulfill({ status: 404 });
	});

	await page.goto('/dashboard/broadcasts');

	const barnArticle = page.getByRole('article', { name: /barn-cam/ });
	const gateArticle = page.getByRole('article', { name: /gate-cam/ });
	await expect(barnArticle).toBeVisible({ timeout: 15_000 });

	// A live Broadcast belongs to its Authority: the Portal offers no delete.
	await expect(barnArticle.getByRole('button', { name: 'Delete' })).toHaveCount(0);

	// Delete the forgotten, offline one.
	await gateArticle.getByRole('button', { name: 'Delete' }).click();
	await expect(page.getByRole('dialog')).toBeVisible();
	await page.getByRole('button', { name: 'Delete Broadcast' }).click();

	await expect(gateArticle).toHaveCount(0);
	expect(deletes).toBe(1);
});
