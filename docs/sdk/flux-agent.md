# Flux Agent (`@persistica/flux-agent`)

Connect an **Agent** to a Flux network, join Channels, and publish/subscribe over the Flux mesh.
Agents run on end-user (untrusted) machines. An Agent holds a *claim*, never the Network Access Token.

Install: `npm i @persistica/flux-agent` (or `bun add @persistica/flux-agent`).

## Prerequisite

A network needs at least one **Authority** ([`@persistica/flux-authority`](./flux-authority.md))
registered on it before any Agent can join. With none present, `connect()` stays in the
`waiting-for-authority` state and keeps retrying until one appears, then rejects with
`NetworkAuthorityNotFoundError`.

## Connect and exchange messages

```ts
import { FluxAgent, type FluxAgentNetworkConnection, type FluxNetworkChannel } from '@persistica/flux-agent';

const agent = new FluxAgent('my-network-id');

// identification is a string or JSON-serializable object — whatever the Authority's
// authorizeAgentConnection callback expects. Second arg is your own stable Agent UID.
const connection: FluxAgentNetworkConnection = await agent.connect({ user: 'alice', code: 'secret' }, 'alice');

const channel: FluxNetworkChannel = await connection.joinChannel('connected-agents');
channel.onPublish<{ text: string }>((msg) => console.log('received', msg));
channel.publish({ text: 'hello mesh' });
```

`publish` broadcasts to every *other* member of a Channel (never echoes to the sender). Delivery is
fire-and-forget / at-most-once.

## Constructor options — `new FluxAgent(networkId, options?)`

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `domain` | `string` | `https://mesh.persistica.io` | Mesh URL incl. protocol. Override only for self-hosted Flux. Point at the **Mesh**, not the Portal. |
| `secretKey` | `string` | – | Optional end-to-end encryption key, never sent to Flux. Channel Message and Broadcast Frame payloads are encrypted with AES-256-GCM, so the Mesh cannot read them. Agents with the same `secretKey` read each other's Messages, and still read plain ones. An Agent without it, or with another key, drops encrypted Messages and logs an error. flux-lite devices cannot decrypt. |
| `retries` | `number` | `10000` | Times to retry a failed message send. |

The wait budget for `connect()` while no Authority is present is fixed by the SDK (not configurable)
because Agents run on untrusted machines.

## Methods

- `agent.connect(identification, agentUid?) → Promise<FluxAgentNetworkConnection>` — authenticates the claim and opens the socket. Rejects on a bad claim, an unreachable/incorrect mesh, or after the retry budget with no Authority present.
- `agent.onNetworkState(cb)` — subscribe to connection state. Always attach this.
- `agent.onMessage(cb)` — messages delivered to the agent.
- `agent.onDirectPublish(cb)` — off-mesh WebRTC peer messages (sender identity is not mesh-stamped).
- `agent.disconnect()`.
- `connection.joinChannel(name) → Promise<FluxNetworkChannel>` / `connection.leaveChannel(name)`.
- `channel.publish(message)` / `channel.onPublish(cb)`.
- `channel.onRevoked(cb)`: the Authority removed this Agent from the channel. No more messages arrive, and a reconnect does not join it again.
- `connection.joinBroadcast(name) → Promise<FluxBroadcast>` — joins a Broadcast (ADR-0006). The Authority grants the role. Rejects with `Broadcast not found` or `Not authorized`, or with a limit of the network's subscription: `Receiver limit reached`, `Live Broadcast limit reached` or `Transfer quota reached`. When the month's transfer quota is used up, a live Broadcast is cut at its next ticket renewal (within 2 minutes): the Broadcaster gets `removed` with `Transfer quota reached`. Above the ingest limit, the Relay drops the main Track and Receivers get the sub Track.
- `broadcast.role` (`'broadcaster'` or `'receiver'`), `broadcast.state` (`'live'` or `'offline'`), `broadcast.on('state', cb)`, `broadcast.on('deleted', cb)`, `broadcast.on('removed', reason => …)`, `broadcast.leave()`. A Receiver stays joined while the Broadcast is offline. After a reconnect the SDK joins again, and a Broadcaster gets its seat back. If the Authority refuses that join, the handle emits `removed` and is dead; call `joinBroadcast` again for a new one. After a passing error (for example no Authority yet after a Mesh restart) the SDK tries again with backoff, and the handle stays.
- Frames go through the Media Relay. The mesh must have `FLUX_MEDIA_RELAY_URL` set (see [Flux Mesh](./flux-mesh.md)); without it, joins work but no Frames flow. Flux is transport only: encode and decode with WebCodecs (or any encoder) in the app.
  - Broadcaster: `broadcast.setTracks({ main: 'avc1.640028', sub: 'avc1.42001f', audio: 'opus' })` announces the codec of each Track. `broadcast.sendFrame({ track, keyframe, timestamp, data })` sends one encoded Frame (`track` is `'main'`, `'sub'` or `'audio'`; `timestamp` in microseconds; `data` a `Uint8Array`). Start each Track with a keyframe. To publish an IP camera, use [`@persistica/flux-rtsp`](./flux-rtsp.md). Without a path to the Relay, Frames are dropped, not queued.
  - Receiver: `broadcast.on('frame', ({ track, keyframe, timestamp, data }) => …)` and `broadcast.on('tracks', codecs => …)` (also `broadcast.tracks`). A new Receiver gets the Frames since the last keyframe at once. `broadcast.requestVideoTrack('sub' | 'main')` picks the video Track; the Relay switches at its next keyframe. A Receiver that cannot keep up gets `sub` and then audio only, and goes back to `main` after 10 s without congestion.
  - `broadcast.path` (`'webrtc'`, `'websocket'`, `'lan'` or `undefined`) and `broadcast.on('path', cb)`. The SDK opens a WebSocket to the Relay first, so Frames flow at once. Where `RTCPeerConnection` exists and the Relay has WebRTC on, it then moves the Frames to a WebRTC data channel (`'webrtc'`). If the channel fails, the Frames go back to the WebSocket and WebRTC is tried again later, with backoff up to 60 s. In Bun, the SDK supplies `RTCPeerConnection` itself (a `bun` export condition installs the werift polyfill): nothing to set up. The SDK reconnects to the Relay with backoff and a new ticket.
  - LAN-direct (`'lan'`, Receivers only): where both Members have `RTCPeerConnection`, a Receiver on the Broadcaster's LAN gets the Frames from the Broadcaster directly, and the Relay pauses for it. Nothing to configure. If the LAN path fails, the Relay resumes from the last keyframe. A Broadcaster serves at most 16 LAN Receivers. A Bun Broadcaster (for example `@persistica/flux-rtsp`) gets this with no setup, the same as the WebRTC path. LAN-direct uses no STUN or TURN server: the Broadcaster offers only the addresses of its own network interfaces. In a container on a bridge network, that is the container address, which the LAN cannot reach. Run a containerised Broadcaster with host networking (`docker run --network host`, `network_mode: host` in compose).
  - With the `secretKey` option, every Agent of the Broadcast encrypts the Frame payloads end to end (AES-GCM, a key per Broadcast). All Agents need the same `secretKey`. The Relay sees only the Frame header (Track, keyframe flag, timestamp, size).
  - A Broadcaster replaced by a newer one gets `removed` (`Seat taken`, or the Relay's reason). A handle that the Authority refuses when it renews its Relay ticket (every 2 minutes) or reconnects to the Relay also gets `removed` (or `deleted`). `agent.disconnect()` closes the Relay paths of all handles.

## Live Cache — typed shared state (ADR-0007)

A **Live Cache key** is a typed, network-scoped value: Flux stores the last value a Cache Writer
set, pushes every change to every Cache Subscriber live, and answers a new subscriber with the
current value at once. One contract holds the key name and the TypeBox schema together, so both
ends derive their types from it — a wrong key-schema pairing does not compile.

```ts
import { defineLiveCache } from '@persistica/flux-agent';
import { Type } from '@sinclair/typebox';

// contracts/live-cache.ts — one definition, both ends import it
const sensorCache = defineLiveCache('sensor-reading', Type.Object({
    celsius: Type.Number(),
    at: Type.Date(),          // exotic types need the superjson codec
}), { codec: 'superjson' });

// Cache Subscriber: the Authority's authorizeCacheSubscriber decides when it opens
const reader = await connection.cacheSubscriber(sensorCache);   // rejects with not-authorized
reader.value((v) => {
    // the current value at once, then every change; undefined = absent or deleted
    console.log('sensor', v?.celsius, v?.at instanceof Date);
});
reader.onError((error) => { /* schema mismatch or decode failure, with the raw value attached */ });
reader.leave();

// Cache Writer: the Authority's authorizeCacheWriter decides when it opens
const writer = await connection.cacheWriter(sensorCache);   // rejects with not-authorized
writer.set({ celsius: 21.4, at: new Date() });
writer.delete();
writer.onError((error) => { /* value-too-large, quota-exceeded */ });
```

- `defineLiveCache(key, schema, { codec })` — key rules as a Channel name (letters, numbers, dashes,
  at most 100). `codec` is `'json'` (default) or `'superjson'` for `Date`, `BigInt`, `RegExp` and
  `undefined` fields: Date in, Date out. A schema the codec cannot carry refuses to build, at
  definition time.
- `connection.cacheSubscriber(contract) → Promise<FluxCacheSubscriber>` — asks the Authority once,
  when it opens, and rejects with `not-authorized` when it refuses. It resolves with the stored
  value; a second call gets the same handle. A refused rejoin after a reconnect goes to `onError`. It has `value`, `onError` and `leave`, and no write
  methods.
- `connection.cacheWriter(contract) → Promise<FluxCacheWriter>` — asks the Authority once, when it
  opens, and rejects with `not-authorized` when it refuses. The approval stands for the socket's
  life. It has `set`, `delete` and `onError`, and no value stream: a writer that must read opens a
  Cache Subscriber too. A second call gets the same handle.
- `reader.value(cb)` — one stream: the current value on subscribe, then every change, and `undefined`
  when the key is deleted or never existed. JSON cannot hold `undefined`, so the absent state cannot
  collide with real data.
- `writer.set(value)` — the contract's schema check runs first and throws at once on a bad shape.
  The value feeds a Cache Subscriber of the same key on this connection (the Mesh never echoes to
  the writer).
- `onError(cb)` — loud, never a silent drop. On a subscriber: a value that fails this build's schema
  (a newer writer elsewhere) or a payload the codec cannot read; the stream stays alive. On a
  writer: a Mesh refusal (`value-too-large`, `quota-exceeded`, or `not-authorized` when the
  Authority refuses the writer again after a reconnect).
- Limits: one value is at most 1 MB. A bigger value throws `value-too-large` in `set`, before
  it is sent. A network's storage quota and monthly transfer allowance
  come from its subscription; above them a write answers `quota-exceeded`.
- After a reconnect the SDK opens every subscriber and writer again; the streams refresh from the
  stored values, and the Authority is asked again for each writer.

## Synchronized collections — lists and objects many Agents write (ADR-0008)

A Synchronized List or Object is a typed collection that every member of the Network reads and
writes at once. The Mesh orders every op and keeps a snapshot, so all members end with the same
collection, and a new member reads it at once.

```ts
import { FluxAgent, defineSynchronizedList, defineSynchronizedObject } from '@persistica/flux-agent';
import { Type } from '@sinclair/typebox';

// One contract per collection, shared by every Agent. The schema is for one element.
export const todos = defineSynchronizedList('todos', Type.Object({ title: Type.String(), done: Type.Boolean() }));
export const settings = defineSynchronizedObject('settings', Type.Number());

const list = await connection.synchronizedList(todos);   // rejects with not-authorized
list.value((items) => render(items));                     // the current list at once, then every change
list.push({ title: 'Feed the fish', done: false });
list.insertAt(0, { title: 'First', done: false });
list.updateAt(1, { title: 'Feed the fish', done: true });
list.removeAt(0);
list.onError((error) => { /* a refused write, or an element this build cannot read */ });

const object = await connection.synchronizedObject(settings);
object.set('volume', 7);
object.delete('volume');
console.log(object.properties);                           // { speed: 2, ... }
```

- One handle per collection reads and writes. The Authority's `authorizeCollection` decides when
  it opens; without the callback every open is refused. A second call gets the same handle.
- A local write shows at once and is confirmed when the Mesh sends it back. A write the Mesh
  refuses (`value-too-large`, `quota-exceeded`) leaves the view and goes to `onError`.
- **Indexes race on intent.** `updateAt(1, …)` addresses the element at index 1 in this member's
  view. When another member inserts at the same time, index 1 can be a different element on
  their side. The collection still converges: every member ends with the same list. Read the
  element from `list.items` just before you write when the intent matters.
- An update or delete of an element that another member deleted first does nothing.
- A write while the connection is down throws (`not connected`): nothing is sent, so nothing is
  lost silently. Write again after the reconnect.
- About 6,000 inserts at one place (always `insertAt(0, …)`, for example) fill that place, and the
  next insert there throws.
- **Hash check.** Every member compares its copy with the Mesh's snapshot hash every
  `hashCheckMs` (default 60 s) or `hashCheckOps` (default 100) ops, and reads the snapshot again on
  a mismatch. A missing sequence number that stays missing for 1 s also reads the snapshot again.
  Set both on the contract: `defineSynchronizedList(name, schema, { hashCheckMs, hashCheckOps })`.
- Limits: the Live Cache limits. One element is at most 1 MB (a bigger one throws
  `value-too-large` at once). A list may hold many elements: the Mesh sends a big snapshot in pages
  of about 1 MB. The snapshot counts toward the
  storage quota, and ops and snapshot reads count toward the transfer allowance.
- After a reconnect the SDK opens every collection again, asks the Authority again, and reads the
  snapshot. A write that was in flight when the socket dropped is in the snapshot or lost.

## Network states — `TNetworkConnectionState`

| State | Meaning |
| --- | --- |
| `authorizing` | Verifying the claim with the mesh. |
| `waiting-for-authority` | Authenticated, but no Authority is registered on the network yet. Retrying until one appears. |
| `connecting` | Opening the WebSocket. |
| `connected` | Ready to join channels and exchange messages. |
| `auth-error` | `connect()` rejected (bad claim, unreachable mesh, or authority never appeared). |
| `disconnected` / `kicked` | Socket closed / removed by an Authority. Not terminal: the SDK signs on again by itself — after ~2 s for a plain disconnect, after 30 min for a kick — and if an attempt fails it keeps retrying with backoff (capped at 30 s), forever. Do not build reconnection app-side; just listen for the state changes. |

## Error-handling pattern

Always attach a state listener and catch the rejection:

```ts
const agent = new FluxAgent('my-network-id');

agent.onNetworkState((state) => {
    if (state === 'waiting-for-authority') {
        console.warn('No Authority online yet — is your authority process running?');
    }
});

try {
    const connection = await agent.connect({ user: 'alice' });
} catch (err) {
    // e.g. NetworkAuthorityNotFoundError — no Authority ever appeared
    console.error('Flux connect failed:', err);
}
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Stuck on `waiting-for-authority`, then `NetworkAuthorityNotFoundError` | No Authority running on the network | Start your `@persistica/flux-authority` process first; verify its Network Access Token. |
| Rejects with `Auth failed: 401` | Claim rejected by the Authority | Send what `authorizeAgentConnection` expects. |
| Rejects with `Mesh server not found` (404) | Wrong `domain` | Use the mesh URL (`https://mesh.persistica.io`), with protocol — not the Portal. |
| A Receiver on the Broadcaster's LAN stays on `'websocket'` or `'webrtc'`, never `'lan'` | The Broadcaster runs in a container on a bridge network, and offers only the container address | Run the Broadcaster with host networking (`--network host`). |
| `❗WebRTC is not available` warning | Running off-browser (Node/Bun) | Harmless. Only Agent-to-Agent peering needs WebRTC; channel messaging goes over the mesh. Broadcast Frames use the WebSocket path without it. |
