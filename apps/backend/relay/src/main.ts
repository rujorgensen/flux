/**
 * The Media Relay service (ADR-0006). By default it runs beside the Mesh, on
 * the Mesh domain at `/relay/`, and reads the ticket secret from the Mesh's
 * Redis (FLUX_MESH_REDIS_URL). It can also run on another machine: then set
 * the same FLUX_MEDIA_RELAY_SECRET on both, and FLUX_MEDIA_RELAY_URL on the Mesh.
 */
import { RedisClient } from 'bun';
import { isIP } from 'node:net';
import type { IBroadcastStats } from '@flux/shared/media';
import { BroadcastUsageRedisService } from '@flux/mesh/store/redis/network-usage';
import { type IMediaRelayWebRtcOptions, MediaRelay, resolveRelaySecret } from '@flux/relay';
import { PicoLogger } from '@utils/pico-logger';

const override: string | undefined = process.env['FLUX_MEDIA_RELAY_SECRET'];
const redisUrl: string | undefined = process.env['FLUX_MESH_REDIS_URL'];
if (!override && !redisUrl) {
	throw new Error('Set FLUX_MESH_REDIS_URL (the Mesh\'s Redis) or FLUX_MEDIA_RELAY_SECRET (the same value as on the Mesh)');
}

// A failure stops the Relay: the container restarts until Redis answers.
const secret: string = await resolveRelaySecret(override, redisUrl ?? '');

// WebRTC needs both: the UDP ports (for example `50000-50100`) open on the
// host, and the address Members reach them at. Without them, Frames stay on
// the WebSocket.
const udpPorts: number[] = (process.env['FLUX_MEDIA_RELAY_UDP_PORTS'] ?? '').split('-').map(Number);
// One address, or an IPv4 and an IPv6 address with a comma between them.
const publicAddresses: string[] = (process.env['FLUX_MEDIA_RELAY_PUBLIC_IP'] ?? '').split(',').map((ip: string) => ip.trim()).filter(Boolean);
const invalidAddress: string | undefined = publicAddresses.find((ip: string) => isIP(ip) === 0);
if (invalidAddress) {
	throw new Error(`FLUX_MEDIA_RELAY_PUBLIC_IP has an invalid IP address: '${invalidAddress}'`);
}
let webrtc: IMediaRelayWebRtcOptions | undefined;

if ((publicAddresses.length > 0) && (udpPorts.length === 2) && udpPorts.every(Number.isInteger) && ((udpPorts[0] as number) < (udpPorts[1] as number))) {
	webrtc = { portRange: [udpPorts[0] as number, udpPorts[1] as number], publicAddresses };
} else if ((publicAddresses.length > 0) || process.env['FLUX_MEDIA_RELAY_UDP_PORTS']) {
	throw new Error('Set both FLUX_MEDIA_RELAY_UDP_PORTS (for example 50000-50100) and FLUX_MEDIA_RELAY_PUBLIC_IP, or neither');
}

// Metering (FLUX-29) needs the Mesh's Redis. A Relay on another machine without it does not meter.
const usage: BroadcastUsageRedisService | undefined = redisUrl ? new BroadcastUsageRedisService(new RedisClient(redisUrl)) : undefined;

export const mediaRelay: MediaRelay = new MediaRelay({
	port: Number(process.env['PORT'] ?? 5_200),
	secret,
	webrtc,
	onStats: usage
		? (stats: IBroadcastStats[]): void =>
			void usage.writeStats(stats).catch((error: unknown) => {
				PicoLogger.warn(`Could not write Broadcast stats: ${error instanceof Error ? error.message : 'unknown'}`, 'relay');
			})
		: undefined,
});
