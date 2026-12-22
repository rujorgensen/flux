# Flux Mesh (`@persistica/flux-mesh`)

The **Mesh** is the WebSocket data-plane server that routes messages between Clients. Use the hosted
mesh at `https://mesh.persistica.io`, or self-host with this package.

Install: `npm i @persistica/flux-mesh` (or `bun add @persistica/flux-mesh`).

## Run a mesh server

```ts
import { FluxMeshServer } from '@persistica/flux-mesh';

const mesh = new FluxMeshServer();
mesh.onReady(() => console.log('🚀 Mesh server running! Ready to receive connections.'));
```

## Notes

- Point every Agent and Authority at your mesh via the `domain` option, e.g. `new FluxAgent('my-network-id', { domain: 'https://mesh.example.com' })`.
- The Mesh is stateless beyond its coordination bus and never touches the Portal's database on the message hot-path.
- Requires `FLUX_MESH_REDIS_URL` (the Redis-protocol coordination bus, e.g. DragonflyDB).
- Broadcasts need the Media Relay for their Frames (ADR-0006). It is a separate service
  (`apps/backend/relay`, image `rujorgensen/persistica-relay`, port 5200 or `PORT`) with no
  database. The self-hosted compose file starts it and needs no setup:
  - The Mesh sends clients to `/relay/` on the host they connected to (`ws://` or `wss://`, from
    `X-Forwarded-Proto` and `X-Forwarded-Host` when a proxy is in front). The proxy routes
    `/relay/*` to the Relay without the prefix, as `Caddyfile.full.standalone` does.
  - The Mesh and the Relay share the ticket secret through the Mesh's Redis (`FLUX_MESH_REDIS_URL`
    on the Relay). The first one to start writes a random secret there.
  - For a Relay on another host, set `FLUX_MEDIA_RELAY_URL` on the Mesh to its public WebSocket URL
    (e.g. `wss://relay.example.com`), and the same `FLUX_MEDIA_RELAY_SECRET` on both
    (`openssl rand -base64 48`). Either setting overrides its default.
  - A Relay restart drops the media sockets; the SDK reconnects with a new ticket. Run one Relay
    per deployment for now.
- Metering (FLUX-29): every 5 s the Relay writes what it measured per Broadcast to the Mesh's Redis:
  the sender, its path and per-Track bitrate and frame rate, each Receiver's path, video Track,
  bitrate and dropped Frames, and the monthly counters (egress bytes, receiver-seconds, keyframe
  cache byte-seconds). The Portal shows them on the Broadcasts page. A Relay without
  `FLUX_MESH_REDIS_URL` (on another host, with only the secret) does not meter.
- Limits against abuse (FLUX-84), per Mesh Process: sign-ons and sockets per client IP (an IPv6 /64
  counts as one), waiting sign-ons and sockets per network, and messages per socket. Over a limit, a
  new connection gets HTTP 429, and the SDK retries. A socket that sends too much gets one error
  message, and then close code 1008. `FLUX_MESH_LIMITS=log` refuses nothing and only logs. The limits
  per IP need the real client address: the proxy in front must set `X-Forwarded-For` (Caddy does).
  Behind two proxies the address is unknown, and only the other limits apply.
- Optional, WebRTC on the Relay: set both `FLUX_MEDIA_RELAY_UDP_PORTS` (a range, e.g. `50000-50100`)
  and `FLUX_MEDIA_RELAY_PUBLIC_IP` (the address clients reach the Relay at; for both
  IPv4 and IPv6, two addresses with a comma between them), and publish that UDP
  range 1:1 on the host. Then Agents that have `RTCPeerConnection` move their Frames to a data channel
  over UDP. The signaling goes over the Agent's WebSocket to the Relay, so it needs no STUN or TURN
  server. Without these variables the Relay answers every offer with "no WebRTC", and Frames stay on
  the WebSocket. Setting only one of them stops the Relay at start.
- The Relay's own load (FLUX-45): every 5 s it measures its process — CPU percent, resident
  memory, total egress and ingest kbit/s, the count of sockets, Broadcasts and Receivers, and the
  keyframe cache bytes — logs one line, and `GET /health?verbose=1` on the Relay returns the last
  measurement as JSON. Plain `GET /health` still answers `ok` (the Docker health check and the
  deploy check use it). The answer has no Network ID or Member address in it.
- Mesh Processes on one Machine send to each other over Unix sockets instead of Redis. By default,
  the sockets are in `flux-mesh-{uid}` in the temp directory, so Processes of the same user find each
  other. Containers do not share that directory: set `FLUX_MACHINE_SOCKET_DIR` to a shared volume.
  Only the mesh Processes must have access to it, because the mesh trusts frames on these sockets.
  Set it to an empty string to turn the sockets off. When a link cannot open, the traffic goes
  through Redis.
