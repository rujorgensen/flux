# Video and audio travel as Broadcasts through a separate Media Relay

**Status: accepted, not implemented.**

Flux carries live video and audio as a **Broadcast**: one sender seat, zero or more receivers, like a
radio. A Broadcast is a separate concept in the domain and the Portal UI, but it reuses Channel
internals (Authority authorization, membership, metering). Flux is transport only: it never encodes or
decodes. Encoded frames pass through unchanged, and consumers (display, recording, analysis) are outside
Flux.

The first use case is an IP camera on a farm with viewers on the internet and on the farm LAN. Video
chat is in scope as N Broadcasts, one per participant.

## Decisions

- **Model.** The Authority creates a Broadcast and grants the sender seat to one Agent and receive rights
  to others. A publish from a receiver is rejected. A Broadcast exists with or without a sender and has
  a `live` / `offline` state. Receivers stay subscribed while it is offline and resume automatically.
- **Tracks.** A Broadcast has tracks: main video, sub video, audio. The codec passes through as-is and
  is announced per track (for example `avc1.640028`). Flux never converts it.
- **Frames.** Each frame has a clear-text header (track, keyframe flag, timestamp, size) and a payload.
  The payload is optionally end-to-end encrypted with the Agent's `secretKey`, as Messages are. The
  Relay needs only the header.
- **Media Relay.** A separate service fans the frames out, so video cannot starve Messages of CPU or
  bandwidth. By default it shares the Mesh domain at `/relay/`, and a self-hoster gets it from the same
  `docker compose up` with no setup: the Mesh and the Relay share the ticket secret through the Mesh's
  Redis (FLUX-35). It can run on another machine, with `FLUX_MEDIA_RELAY_URL` and
  `FLUX_MEDIA_RELAY_SECRET`. The Mesh keeps auth and Broadcast state, and tells the
  SDK which Relay to use. The WebRTC signaling with the Relay goes over the Member's Relay WebSocket,
  which the Mesh's ticket already authorizes (FLUX-26). The LAN-direct signaling also goes through the Relay, between the two sockets of one Broadcast (FLUX-28). The developer configures only `domain`.
- **Transport-agnostic.** Frame format, drop rules, track switching and the keyframe cache live in one
  shared library. Transports are adapters: WebRTC data channels and WebSocket now, WebTransport later.
  The data channel is reliable and ordered, as the WebSocket is: the Relay's drop rules, not the
  transport, keep the latency low. Unordered without retransmits loses almost every large keyframe
  (one lost packet of about 870 loses it), and late keyframes are useless to a decoder. Partial
  reliability (`maxRetransmits`) lost Frames between Chrome and werift even on localhost. Frames larger
  than one data channel message (64 KiB in werift) travel in chunks.
- **Fallback.** The SDK opens the WebSocket first, so Frames flow at once, then offers WebRTC over it
  and moves the Frames to the data channel when it opens. When the channel fails, the Frames go back
  to the WebSocket and the SDK tries WebRTC again with backoff. Control messages (tickets, codecs,
  track requests) stay on the WebSocket. The current path (`lan`, `webrtc`, `websocket`) is visible to the
  developer and in the Portal.
- **Slow receivers.** The Relay skips frames up to the next keyframe, then moves the receiver to the
  sub stream at a keyframe. It drops video before audio. A receiver with a poor connection is not
  otherwise our problem.
- **Keyframe cache.** The Relay keeps the frames since the last keyframe per track and sends them to a
  new receiver, so the picture shows at once. It clears the cache when the sender goes offline.
- **LAN-direct.** A receiver on the sender's LAN connects to the sender directly over WebRTC, using ICE
  host candidates only. All other receivers use the Relay. Internet-direct peering is a later option.
  If the direct path fails, the receiver falls back to the Relay. How: ADR-0003 (FLUX-28).
- **Camera ingest.** `@persistica/flux-rtsp` (FLUX-27) is a separate package: a Bun bridge on the camera LAN that
  reads RTSP with `ffmpeg -c copy` (no re-encode) and publishes both camera streams.
- **Flux Lite** never sends or receives video.

## Metering and limits

- Metered: Relay egress bytes per Broadcast, keyframe cache MB-hours, receiver-minutes (display only at
  first). The Relay writes them to the Mesh's Redis every 5 s, with live stats per Member, and the
  Portal's Broadcasts page shows them (FLUX-29). LAN-direct stats are reported by the sender and shown in the Portal as self-reported. They are
  never billed (ADR-0004: Clients are untrusted).
- Limits per Subscription: concurrent live Broadcasts (a new one is refused), receivers per Broadcast
  (a new receiver is refused), ingest bitrate (the Relay drops the main stream and keeps sub and audio),
  total data transfer (the Broadcast is cut and none can start until reset). A warning email at 80% of
  the transfer quota is planned, not built.
- How (FLUX-29): the Portal writes each network's limits from its subscription to the Mesh's Redis (at
  start, hourly, and when a network is created). The Mesh checks them at each join; a Broadcaster's
  join every 2 minutes renews its Relay ticket, so a used-up quota cuts a live Broadcast within that
  time and resets with the UTC month. The ingest limit travels in the Broadcaster's ticket, and the
  Relay measures the main Track over 2 s windows. The live count is read outside a script (Dragonfly
  allows scripts only their declared keys), so two Broadcasts that go live at the same moment can pass
  the limit by one.

## Relay load

- The Relay measures its own process every stats interval (FLUX-45): CPU percent, resident memory
  (RSS), total egress and ingest kbit/s, the count of sockets, Broadcasts and Receivers, and the
  keyframe cache bytes. It logs one line per interval, and `GET /health?verbose=1` returns the last
  measurement as JSON. Plain `GET /health` keeps answering `ok` with 200: the Docker health check
  and the deploy check use it. The numbers are process-wide only: no Network ID or Member address
  is on the public endpoint, so an operator can read the load of `mesh.persistica.io/relay/...`
  in production.

## Considered options

- **Peer-to-peer fan-out from the sender**: rejected. Each viewer costs one full upload, and farm
  uplinks are 2 to 10 Mbit/s. Peer data is also invisible to metering.
- **Video inside the Mesh processes**: rejected. One camera at 4 Mbit/s with 10 receivers is 40 Mbit/s,
  more than all JSON traffic together.
- **WebTransport / Media over QUIC first**: deferred. It is where the standard goes, but Bun has no
  WebTransport yet (oven-sh/bun#13656, open as of 2026-12). The adapter design makes the move cheap.
- **HLS / DASH segments**: rejected for the fast path. 3 to 10 s of delay.
- **A Broadcast as a plain Channel**: rejected. One sender changes the relay logic, and the Portal must
  show sender, receivers and per-receiver speed.

## Consequences

- Server-side WebRTC in Bun is werift: the Relay uses it directly, Bun Agents through its
  `RTCPeerConnection` polyfill, which the Agent SDK installs itself (FLUX-54). LAN-direct has its own multi-peer Peer Connections in the Broadcast
  handle; the generic Agent-to-Agent peering of ADR-0003 is still partial.
- The Relay host must expose UDP ports for WebRTC (`FLUX_MEDIA_RELAY_UDP_PORTS`,
  `FLUX_MEDIA_RELAY_PUBLIC_IP`). Without them, the Relay stays on WebSocket. The Coolify proxy is built for HTTP and WebSocket.
- Video through the Relay is visible to the operator only as headers when `secretKey` is set.
