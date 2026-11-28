# Message Delivery — design spec

Status: **implemented** (see §8 for where the build differs from this design). This document
makes the ADR-0005 decision ready to build. The terminology lives in `CONTEXT.md` (Delivery Path,
Member Distribution).

## 1. Problem

The Mesh today publishes every Channel message to every Process. A publish does two things:
`bunServer.publish` for local Members, and a Redis pub/sub event (`~{channel}`, received via the
`~*` pattern subscription) that every other Process re-publishes locally. This holds even when all
Members sit on one Process, and it makes a same-Machine hop pay a Redis round trip. The pieces for
smarter routing exist but are unused:

- `TMemberDistribution` (`same-process` / `same-machine` / `distributed`) is derived and written to
  the Channel hash on every join and leave
  (`libs/flux/mesh/store/redis/network-channel/src/lib/network-channel.redis.hash.ts`).
- A `channel-updated` global Redis event already announces Channel state changes to all Processes
  (`NetworkChannelRedisEvents.advertiseChannelStateChange`), carrying
  `{ channelName, memberDistribution, members }`.
- `OutgoingMessageRouter` and `ProcessMessageRouter`
  (`packages/flux/mesh/src/routing/`) already pick a path per direct message, but route same-Machine
  hops through Redis with `// ! Route through Redis for now` TODO markers.

## 2. Delivery Paths

| Path | Used for | Transport |
|---|---|---|
| `local` | Members on the publishing Process | Bun `bunServer.publish` (in-memory topic fan-out) |
| `machine` | Members on other Processes of the same Machine | Direct Unix-socket link between the two Processes; per-peer Redis-hop fallback |
| `mesh` | Members on other Machines | One Redis publish on the Channel's own Redis channel |
| `peer` (future) | Direct Agent-to-Agent data | WebRTC, off the Mesh — see ADR-0003; out of scope |

Note on "same thread": a mesh Process serves all of its sockets from one Bun event loop, so
"in-process" and "same thread" are the same tier. No fourth intra-process tier exists.

### Rules (ADR-0005)

1. **Per-peer targeting.** Each publish fans out along the minimal set of paths: `local` for
   same-Process Members, `machine` for same-Machine peers, one `mesh` publish for remote Machines.
   A remote Member joining never changes the path of existing Members' copies.
2. **No broadcast.** A Process receives a Channel's messages only while it holds local Members.
3. **Loss-free switching.** Frames carry a per-sender sequence number. During a Member
   Distribution flip, the publisher overlaps the old and new path; receivers suppress duplicates by
   `(sender Client ID, sequence)`.
4. **Ceiling.** A crash or network split can still lose in-flight messages (ADR-0001, at-most-once;
   durable queues deferred). Path switching itself loses nothing.
5. **Fallback.** If a `machine` link cannot be established, that peer's copies ride the `mesh`
   path. Self-hosters without a shared socket directory keep today's behavior.

## 3. Components

### 3.1 Membership cache (per Process)

The publishing Process must know, per Channel, which Processes hold Members — without a Redis read
per publish. It keeps:

```
channelKey (networkId + channelName)
  → Map<TProcessAddress, member count>
```

- **Sync source:** the join/leave flow. `joinNetworkChannel` / `leaveNetworkChannel` already update
  the member set in Redis; extend the `channel-updated` event to carry the member **address**
  (or a per-Process delta), so every Process can maintain the cache from the event stream.
- **Startup:** on boot, a Process reads each Channel's member addresses once (it already reads its
  own Channels for reconnection bookkeeping), then relies on events.
- The cache is advisory, not authoritative; the Redis hash remains the source of truth. A stale
  or missed event degrades to at-most-once, never to mis-routing, because delivery targets are
  derived from the cache only for path selection — membership checks stay keyed to the sender's
  joined-channel set (as today).

### 3.2 MachinePath (UDS link manager)

- Each Process listens on a Unix socket in a configurable directory
  (`FLUX_MACHINE_SOCKET_DIR`, default `/tmp/flux-sockets` or similar). The socket file is named
  after the Process address (sanitized; the machine address is shared per host).
- Processes discover same-Machine peers from the membership cache / process registry (processes
  already know each other's `TProcessAddress` through the coordination bus).
- On first traffic to a peer (or on peer discovery), the Process connects to the peer's socket.
  Connection state: `connected | fallback`. `fallback` = connect failed or socket missing → use the
  Redis hop for that peer, retry lazily (e.g. on next publish, or on a peer-registry event).
- Wire format: length-prefixed frames; payload identical to the Redis-path payload so no
  re-encoding exists.
- Liveness: the link is demand-driven; a send failure marks the peer `fallback` and re-routes that
  frame through Redis. No dedicated heartbeat protocol in v1 — a broken link surfaces as a send
  error and falls back.
- Containers: a Process must be able to opt out (unset socket dir ⇒ machine path disabled; all
  same-Machine traffic rides Redis, as today).

### 3.3 ChannelMeshBridge (rewrite of `GlobalChannelPubsub`)

Replaces the `~*` pattern broadcast for Channel traffic:

- **Subscribe:** when the first local Member joins a Channel, the Process subscribes to that
  Channel's Redis channel (`~networks/{networkId}/channels/{channelName}`) **and awaits the
  subscription before acking the join** to the Client.
- **Unsubscribe:** when the last local Member leaves, unsubscribe. A Channel with no local
  Members receives nothing.
- **Publish:** one Redis publish per Channel message for the `mesh` subset. The sender's own
  Process is excluded implicitly (it does not receive its own Redis publish; local delivery is
  `bunServer.publish` with sender exclusion, as today).
- Authority events (`channel-created`, `channel-empty`, network token events) are **not** Channel
  traffic; they keep their existing global event channels. The `~*` pattern subscription is
  retired only after every consumer is moved to explicit subscriptions.

### 3.4 Sequence stamping and dedupe

- The Mesh already stamps the delivered frame with the authoritative sender Client ID (ADR-0004).
  Add a second stamp: a monotonically increasing sequence number, scoped to the sender's
  **connection** (a reconnect yields a new Client ID, so no cross-connection sequence tracking is
  needed).
- Receivers dedupe per Channel: a small structure per sender Client ID holding the highest
  accepted sequence plus a bounded set for out-of-order arrivals within a flip window (e.g. the
  last 64 sequence numbers). Entries expire when the sender leaves the Channel or disconnects.
- Dedupe happens where the frame enters a Process (`machine` and `mesh` receive paths), before
  `bunServer.publish` fans it out locally.

### 3.5 DeliveryPathRouter

A single decision point, used by Channel fan-out, direct messages, and RPC:

```
select(addresses: TAddress[], exclude: TAddress): PathAction[]
  → { path: 'local',  clientId... }        // pass to bunServer.publish / local callback
  → { path: 'machine', peer: TProcessAddress }   // via MachinePath link or Redis fallback
  → { path: 'mesh' }                              // one ChannelMeshBridge publish
```

- Channel fan-out calls it with the Channel's member addresses from the membership cache.
- `OutgoingMessageRouter` / `ProcessMessageRouter` call the same logic for a single address and
  adopt `machine` for same-Machine peers — this closes their Redis-stand-in TODOs. The global RPC
  client (`global-rpc-client.class.ts`) benefits automatically.

## 4. Flows

### 4.1 Join a Channel
1. Authority authorizes the join (unchanged).
2. `ws.subscribe(topic)` (Bun) — unchanged.
3. `joinNetworkChannel` updates Redis member set + distribution (unchanged), and emits the
   extended `channel-updated` event with the member address.
4. **New:** Process subscribes to the Channel's Redis channel (if not already subscribed), and
   awaits it.
5. Only then is `SUBSCRIBED_NETWORK_CHANNEL_NAME` acked to the Client.
6. Other Processes update their membership caches from the event. A first remote-machine Member
   starts the flip overlap (below).

### 4.2 Publish to a Channel
1. Sender must be a Member (unchanged; else the message is dropped and logged, as today).
2. Stamp: sender Client ID + sequence.
3. `bunServer.publish` for local Members, sender excluded (unchanged).
4. For same-Machine peer Processes from the cache: send via the UDS link (or Redis-hop fallback).
5. If any Member sits on another Machine: one `ChannelMeshBridge` publish.

### 4.3 Distribution flip (overlap window)
When the cache shows the remote-subset composition changed in kind (a peer Process appeared or
disappeared, a Machine appeared or disappeared):
1. The publisher sends on both the old and new path for a short overlap (a fixed grace period,
   e.g. 1–2 s, or until the first frame is seen acked — grace period is simpler and sufficient).
2. Receivers dedupe by `(sender, sequence)`.
3. After the grace period, the retired path stops.

This makes joins and leaves loss-free without any barrier. Duplication inside the window is
normal and suppressed.

### 4.4 Leave / disconnect
- Last local Member leaves ⇒ Redis unsubscribe; cache updates flow from the event.
- Channel becomes empty ⇒ Channel deletion (unchanged) plus unsubscribe by any Process still
  subscribed.

### 4.5 Process crash
- Redis state cleanup exists (`ws-socket-close` path). Peers mark the dead Process's UDS link
  failed → `fallback` → and the peer-registry event removes it; dedupe state for its senders
  expires with their Channels.

## 5. Edge cases and invariants

- **Sender exclusion** is preserved on every path (Bun publish excludes the sender socket; UDS and
  Redis carries never include the sender's Process as a receiver of its own publish).
- **Duplicate frames** may leave a Process during a flip window; dedupe removes them before local
  fan-out. A Client never sees a duplicate Channel message from the same sender sequence.
- **Stale membership cache** (missed event) ⇒ a message may miss a just-joined remote Member
  (at-most-once, same class as ADR-0001) or reach a Process whose last Member just left; the
  latter is harmless — `bunServer.publish` fans out to sockets still subscribed to the topic.
- **UDS link dies mid-publish** ⇒ send error ⇒ re-route that frame through Redis, mark peer
  `fallback`. No loss.
- **Redis down** ⇒ the `mesh` path is down mesh-wide; this is the existing Dragonfly-down failure
  mode and is not made worse by this design.
- **Ordering:** within a sender, per-path ordering holds (UDS and Redis are each ordered); the
  overlap window can interleave two paths, so receivers may see out-of-order sequence numbers
  briefly. Dedupe must therefore be a bounded set, not a strict `last + 1` check.

## 6. Implementation order (suggested)

1. Sequence stamping + receiver dedupe (foundation; observable via a `FLUX_TRACE_DELIVERY` flag).
2. `ChannelMeshBridge`: per-Channel Redis subscriptions, subscribe-before-ack join; retire the
   `~*` Channel broadcast.
3. Membership cache + extended `channel-updated` event payload (member address delta).
4. `DeliveryPathRouter`; adopt it in Channel fan-out, then in `OutgoingMessageRouter` /
   `ProcessMessageRouter` / RPC.
5. `MachinePath` UDS links with per-peer Redis fallback and flip-overlap.
6. Flip overlap windows on distribution changes.

## 7. Open implementation questions

- Event payload shape for member deltas (full per-Process counts vs. add/remove deltas) — pick
  deltas; they keep events small and idempotent on replay.
- Overlap grace period value; measure with the demo app under churn.
- Whether `ws-socket-close` must also close the peer's UDS link explicitly, or lazy failure
  detection on next send is enough (v1: lazy).

## 8. As built

Code: `packages/flux/mesh/src/routing/channel-delivery/` (ChannelMeshBridge, membership cache,
dedupe) and `packages/flux/mesh/src/routing/machine-path/` (MachinePath, frames).

- **The `~*` broadcast never worked.** Bun's `RedisClient.subscribe` is `SUBSCRIBE`, not
  `PSUBSCRIBE`, so `~*` was a literal channel name. Before this change, Channel messages never
  reached other Processes. The Authority events `channel-created` / `channel-empty` on
  `GlobalChannelPubsub` had the same bug. Now a Process subscribes to the literal key of each event
  when an Authority on it subscribes to the events.
- **The mesh publish is sent only when a listener needs it.** Listeners are the other Member
  Processes and the Portal's live packet views. When the local and machine paths served all of
  them, there is no Redis publish. The Portal's packet view announces itself on the membership key
  (`+sniffer/{uuid}`) and answers each `+` from a Process that opens the Channel later. While it
  listens, the mesh publishes on `~networks/{networkId}/channels/{name}`. The header
  `{senderProcess};{senderClientId};{sequence};{servedByMachinePath}` lists the peers that the
  machine path already served; they drop the Redis copy. The Portal parser ignores the header.
  A Portal that stops without `-` only makes the mesh keep publishing, which is safe.
- **Membership cache source** is a per-Channel Redis channel `~networks/{networkId}/channels/{name}/members`
  that carries `+{processAddress}` / `-{processAddress}`, not an extended `channel-updated` event.
  `channel-updated` is one key per Network, so every Process of the Network would get every join and
  leave of every Channel. Only Processes with Members subscribe to the per-Channel key. A Process
  seeds the cache from the member set when it opens the Channel.
- **Flip overlap** is per machine link: for `MACHINE_PATH_OVERLAP_MS` (1 s) after a link opens, the
  peer gets both copies and dedupes. A peer without a link (still connecting, or failed) is served by
  the mesh publish alone.
- **Direct messages and RPC** go to a per-Process inbox: the machine path when the peer is on this
  Machine and its link is up, else the Redis channel `{processAddress}/inbox`. Before this change,
  a direct message to a Client on another Process went to the Redis channel `{address}`, which no
  Process subscribed to. An Agent on a Process without the Authority therefore could not connect:
  the RPC timed out and the Authority was unregistered as unresponsive.
- **The machine path is on by default.** The default directory is `{tmpdir}/flux-mesh-{uid}`. The
  mesh refuses it when another user owns it or when other users can access it, because any user can
  create a path in the temp directory first. `FLUX_MACHINE_SOCKET_DIR` sets another directory, and
  an empty value turns the machine path off.
- **Dedupe state** expires after 60 s without frames from a sender, not on leave or disconnect.
- **Tests:** `routing/machine-path/machine-path.spec.ts` (frames, dedupe, links) and
  `mesh-e2e/src/delivery-paths.spec.ts` (three real mesh Processes, with and without the machine path).
