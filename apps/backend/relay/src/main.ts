/**
 * The Media Relay service (ADR-0006). Runs apart from the Mesh, also on another
 * machine. The Mesh signs the tickets with the same FLUX_MEDIA_RELAY_SECRET and
 * gives clients the Relay's public URL (FLUX_MEDIA_RELAY_URL on the Mesh).
 */
import { type IMediaRelayWebRtcOptions, MediaRelay } from '@flux/relay';

const secret: string | undefined = process.env['FLUX_MEDIA_RELAY_SECRET'];
if (!secret) {
    throw new Error('Missing FLUX_MEDIA_RELAY_SECRET: set the same value on the Mesh and the Relay');
}

// WebRTC needs both: the UDP ports (for example `50000-50100`) open on the
// host, and the address Members reach them at. Without them, Frames stay on
// the WebSocket.
const udpPorts: number[] = (process.env['FLUX_MEDIA_RELAY_UDP_PORTS'] ?? '').split('-').map(Number);
const publicAddress: string | undefined = process.env['FLUX_MEDIA_RELAY_PUBLIC_IP'];
let webrtc: IMediaRelayWebRtcOptions | undefined;

if (publicAddress && (udpPorts.length === 2) && udpPorts.every(Number.isInteger) && ((udpPorts[0] as number) < (udpPorts[1] as number))) {
    webrtc = { portRange: [udpPorts[0] as number, udpPorts[1] as number], publicAddress };
} else if (publicAddress || process.env['FLUX_MEDIA_RELAY_UDP_PORTS']) {
    throw new Error('Set both FLUX_MEDIA_RELAY_UDP_PORTS (for example 50000-50100) and FLUX_MEDIA_RELAY_PUBLIC_IP, or neither');
}

export const mediaRelay: MediaRelay = new MediaRelay({
    port: Number(process.env['PORT'] ?? 5_200),
    secret,
    webrtc,
});
