// Bun entry: the SDK supplies `RTCPeerConnection` itself, so a Bun app gets
// the WebRTC and LAN-direct Broadcast paths with no setup. Werift is a plain
// dependency here, so a Node app never loads it.
import { installPolyfill } from 'werift/polyfill';

// An app that installed its own polyfill (for example with other options)
// keeps it. A future native `RTCPeerConnection` also wins.
if (typeof globalThis.RTCPeerConnection !== 'function') {
	installPolyfill({ mediaRegister: [] });
}

export * from './index';
