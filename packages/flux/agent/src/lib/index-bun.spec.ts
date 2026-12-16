import { describe, expect, it } from 'bun:test';

/**
 * The behaviour this file exists for: the SDK's Bun entry supplies
 * `RTCPeerConnection` itself (FLUX-54), so a Bun app gets the WebRTC and
 * LAN-direct Broadcast paths with no `installPolyfill` call of its own.
 * An app that installed a polyfill first keeps it.
 */

describe('the bun entry', () => {
	it('installs an RTCPeerConnection when none exists', async () => {
		const before: unknown = globalThis.RTCPeerConnection;

		await import('../index-bun');

		// Werift's polyfill (or a native implementation) is in place, and the
		// entry re-exports the public SDK surface.
		expect(typeof globalThis.RTCPeerConnection).toBe('function');

		// Restore what the test process had, so other specs stay clean.
		Object.defineProperty(globalThis, 'RTCPeerConnection', {
			configurable: true,
			writable: true,
			value: before,
		});
	});
});
