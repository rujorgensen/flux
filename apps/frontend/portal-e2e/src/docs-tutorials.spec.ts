import { expect, test } from '@playwright/test';

// The docs pages sit behind the auth guard. A stub session and network let the test open them without a real login.
test.beforeEach(async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.route('**/api/auth/get-session**', (route) => route.fulfill({
        json: {
            session: { id: 's', userId: 'u', token: 't', expiresAt: '2099-01-01T00:00:00.000Z' },
            user: { id: 'u', name: 'E2E', email: 'e2e@example.test', emailVerified: true },
        },
    }));
    await page.route('**/api/networks', (route) => route.fulfill({
        json: [{ id: 'net-e2e', alias: 'E2E', subscription: 'free', users: [{ userId: 'u', role: 'owner' }] }],
    }));
    // The Broadcasts link opens the Broadcasts page
    await page.route('**/api/networks/net-e2e/broadcasts', (route) => route.fulfill({
        json: { broadcasts: [], usage: { month: '2026-12', egressBytes: 0, receiverSeconds: 0, cacheByteSeconds: 0, egressBytesByBroadcast: {} }, limits: {} },
    }));
});

test('Tutorials shows the camera Broadcast tutorial, with working copy buttons and a link to Broadcasts', async ({ page }) => {
    await page.goto('/docs/tutorials');

    await expect(page.getByRole('heading', { name: 'Stream an IP camera to the browser' })).toBeVisible({ timeout: 15_000 });

    // Each copy button puts its own snippet on the clipboard
    const snippets: [string, string][] = [
        ['auth/camera-authority.ts', 'authorizeBroadcastAccess'],
        ['camera/bridge.ts', 'startRtspBridge'],
        ['client/viewer.ts', 'new EncodedVideoChunk'],
    ];
    for (const [file, expected] of snippets) {
        const block = page.locator('div.not-prose', { has: page.getByText(file, { exact: true }) });
        await expect(block.locator('code')).toContainText(expected);
        await block.getByRole('button', { name: 'Copy' }).click();
        await expect(block.getByRole('button', { name: 'Copied!' })).toBeVisible();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(expected);
    }

    await page.getByRole('link', { name: 'Broadcasts', exact: true }).last().click();
    await expect(page).toHaveURL(/\/dashboard\/broadcasts$/);
});
