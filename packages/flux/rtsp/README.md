# flux-rtsp

Publishes an IP camera as a Flux Broadcast. A Bun bridge on the camera's LAN: ffmpeg reads the RTSP
streams with `-c copy` (no re-encode), and the bridge sends the main stream, the sub stream and the AAC
audio as Broadcast Tracks, with their codec strings. Needs `ffmpeg` and `ffprobe`.

```ts
const broadcast = await connection.joinBroadcast('barn-camera');
const bridge = startRtspBridge({ broadcast, main: 'rtsp://192.168.1.20/stream1', sub: 'rtsp://192.168.1.20/stream2' });
```

Full docs: [docs/sdk/flux-rtsp.md](https://github.com/rujorgensen/flux/blob/main/docs/sdk/flux-rtsp.md).
