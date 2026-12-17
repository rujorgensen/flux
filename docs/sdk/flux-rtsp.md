# Flux RTSP (`@persistica/flux-rtsp`)

Publishes an IP camera as a Broadcast ([ADR-0006](../adr/0006-broadcasts-and-media-relay.md)). Run it in
Bun on the camera's LAN. It starts ffmpeg with `-c copy`, so the camera's video and audio pass through
without a re-encode, and sends each access unit as a Frame with
[`broadcast.sendFrame`](./flux-agent.md).

Install: `bun add @persistica/flux-rtsp @persistica/flux-agent`. It needs `ffmpeg` and `ffprobe` on the
`PATH` (or pass `ffmpeg`).

```ts
import { FluxAgent } from '@persistica/flux-agent';
import { startRtspBridge } from '@persistica/flux-rtsp';

const connection = await new FluxAgent('my-network', { domain: 'https://mesh.persistica.io' }).connect('camera-1');
const broadcast = await connection.joinBroadcast('barn-camera'); // The Authority gives this Agent the Broadcaster role.

const bridge = startRtspBridge({
    broadcast,
    main: 'rtsp://user:pass@192.168.1.20:554/stream1',
    sub: 'rtsp://user:pass@192.168.1.20:554/stream2', // Optional.
});
// bridge.stop() stops ffmpeg. The Broadcast stays joined.
```

| Option | Type | Default | Description |
|---|---|---|---|
| `broadcast` | `FluxBroadcast` | – | The Broadcast, joined as the Broadcaster. |
| `main` | `string` | – | The main stream. Its first video stream is the `main` Track, its first audio stream the `audio` Track if it is AAC. Any ffmpeg input works; RTSP uses TCP. |
| `sub` | `string` | – | The sub stream, for the `sub` Track. Its audio is not used. |
| `ffmpeg` | `string` | `ffmpeg` | The ffmpeg executable. `ffprobe` is taken from the same folder. |
| `onError` | `(error: Error) => void` | `console.error` | Called when ffmpeg stops or the audio cannot be used. |

- **Codecs.** Video: H.264 (`avc1.…`) and H.265 (`hev1.…`). Audio: AAC (`mp4a.40.…`). The bridge reads the
  codec string from the stream and announces it with `setTracks`. A camera with G.711 or other audio
  gives a Broadcast without audio. Other video codecs (MJPEG) are not sent.
- **Frames.** Video Frames are Annex B access units with the parameter sets on every keyframe. Audio
  Frames are ADTS frames. WebCodecs decodes both without a `description`. Timestamps are in
  microseconds: the wall clock at the first Frame, then the camera's own clock.
- **Restarts.** When ffmpeg stops (camera reboot, network loss), the bridge reports it to `onError` and
  starts ffmpeg again after 1 s, with backoff up to 30 s. Each Track starts again with a keyframe.
- **Latency.** ffmpeg writes MPEG-TS, and a Frame is complete only when the next one starts: each Frame
  waits one frame interval (40 ms at 25 fps).
- **LAN viewers.** The bridge runs on Bun, where `@persistica/flux-agent` supplies
  `RTCPeerConnection` itself. Then viewers on the camera's LAN get the Frames from the bridge
  directly, and not through the Relay (LAN-direct). In Docker, run the bridge with host networking (`--network host`): on a bridge network, viewers
  cannot reach the container address, and their Frames go through the Relay.
