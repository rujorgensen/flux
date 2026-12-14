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
  (`apps/backend/relay`, image `rujorgensen/persistica-relay`, port 5200 or `PORT`) with no Redis
  and no database. Clients connect to it directly, so it needs its own public URL. Set the same
  long random secret on both: `FLUX_MEDIA_RELAY_SECRET` (`openssl rand -base64 48`). On the Mesh,
  also set `FLUX_MEDIA_RELAY_URL` to the Relay's public WebSocket URL, e.g. `wss://relay.example.com`.
  Without these, Broadcasts work but no Frames flow. A Relay restart drops the media sockets;
  the SDK reconnects with a new ticket. Run one Relay per deployment for now.
- Optional, WebRTC on the Relay: set both `FLUX_MEDIA_RELAY_UDP_PORTS` (a range, e.g. `50000-50100`)
  and `FLUX_MEDIA_RELAY_PUBLIC_IP` (the address clients reach the Relay at), and publish that UDP
  range 1:1 on the host. Then Agents that have `RTCPeerConnection` move their Frames to a data channel
  over UDP. The signaling goes over the Agent's WebSocket to the Relay, so it needs no STUN or TURN
  server. Without these variables the Relay answers every offer with "no WebRTC", and Frames stay on
  the WebSocket. Setting only one of them stops the Relay at start.
- Mesh Processes on one Machine send to each other over Unix sockets instead of Redis. By default,
  the sockets are in `flux-mesh-{uid}` in the temp directory, so Processes of the same user find each
  other. Containers do not share that directory: set `FLUX_MACHINE_SOCKET_DIR` to a shared volume.
  Only the mesh Processes must have access to it, because the mesh trusts frames on these sockets.
  Set it to an empty string to turn the sockets off. When a link cannot open, the traffic goes
  through Redis.
