import {
	describe,
	expect,
	it,
} from 'bun:test';
import { startRtspBridge } from './rtsp-bridge';

// The bridge only calls these two on the Broadcast
const broadcast = { setTracks: (): void => {}, sendFrame: (): void => {} } as unknown as Parameters<typeof startRtspBridge>[0]['broadcast'];

describe.skipIf(!Bun.which('ffmpeg') || !Bun.which('ffprobe'))('startRtspBridge', (): void => {
	it('stops ffmpeg when the camera goes silent, so the bridge can start it again', async (): Promise<void> => {
		// A camera behind a pulled cable: the connection stays open, and nothing comes back
		const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: (): void => {} } });
		const error: Promise<Error> = new Promise((resolve: (error: Error) => void): void => {
			const bridge = startRtspBridge({
				broadcast,
				main: `rtsp://127.0.0.1:${silent.port}/s0`,
				timeoutMs: 500,
				onError: (e: Error): void => {
					bridge.stop();
					resolve(e);
				},
			});
		});

		try {
			expect((await error).message).toContain('ffmpeg stopped');
		} finally {
			silent.stop(true);
		}
	}, 10_000);
});
