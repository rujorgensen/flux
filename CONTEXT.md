# Flux

Flux is a WebSocket **mesh**: participants connect over sockets to a distributed set of mesh
processes and exchange messages within named **Networks** and their **Channels**. This document is
the ubiquitous language of the mesh domain — a glossary, not a spec.

## Language

### Planes

**Mesh**:
The data plane — the WebSocket server Processes (spread across Machines, coordinated via DragonflyDB)
that authorize joins and route messages between Members in real time. Stateless beyond Dragonfly: it
holds no persistent configuration and never touches the Portal's database on the message hot-path.

**Portal**:
The control plane — a Prisma-backed application (backend API + dashboard frontend) that manages
Networks, rotates Network Tokens, sets Subscriptions, and surfaces live stats. It owns all persistent
configuration and never sits in the message hot-path.

### Participants

**Client**:
Any party holding a live socket connection to the mesh. The base concept — every connected party is
a Client, identified by a Client ID and reachable at an Address. An Agent and an Authority are the
two roles a Client can play.

**Client ID** (`TClientId`):
The mesh-assigned, per-connection identifier for a Client (a server-generated nanoid). Distinct from
an Agent UID.
_Avoid_: socket id

**Agent** (`FluxAgent`):
A Client that participates in a Network — joins Channels, publishes and subscribes, and can peer
directly with other Agents. Carries its own caller-supplied Agent UID in addition to its Client ID.
_Avoid_: Client (an Agent is a *kind of* Client, not a synonym), Peer, Node

**Agent UID** (`TAgentOwnUId`):
An Agent's own, caller-supplied, stable identifier — chosen by the connecting application, not
assigned by the mesh. Distinct from the Client ID.
_Avoid_: clientUID, ownUID (the code mixes these; "Agent UID" is canonical)

**Authority** (Network Authority):
A Client that authorizes Agents to join a specific Network by verifying their claim. A Network may
have **many** Authorities, which share the authorization load. Identified by its Client ID and
Address; has no Agent UID.
_Avoid_: Network owner (a Network is not owned by a single Authority), verifier

### Networks

**Network**:
A named, hard-isolated namespace on the mesh that Agents join to exchange messages. Agents and
Channels always belong to exactly one Network — there is no cross-Network messaging. Authorized by
one or more Authorities, capped by a Subscription, and accessed via Network Tokens.

**Network Token** (`TNetworkToken_S`):
The Network's secret, managed and rotated by the Portal. It serves two purposes with one value: an
Authority presents a valid Network Token to register itself for the Network, and the Portal API
validates it for control-plane reads. A Network can have several; exactly one is primary; a retired
token carries a `rotatedOutAt`.
_Avoid_: Network Access Token, API key (the authority-registration token *is* the Network Token)

**Agent Claim**:
The credential an Agent presents when requesting to join a Network. An Authority verifies it via its
`authorizeAgentConnection` callback; the verification logic is application-defined, not prescribed by
the mesh (a parallel `authorizeChannelAccess` gates per-Channel joins). Distinct from a Network Token
— Agents never hold a Network Token.
_Avoid_: access code, agent token

**Subscription**:
A Network's plan — `free`, `medium`, or `high` — that caps the number of Members allowed per Channel
(25 / 500 / 100 000).
_Avoid_: Plan, tier (use "Subscription")

### Channels

**Channel**:
A pub/sub topic scoped to one Network. An Agent joins a Channel as a Member, publishes messages to it,
and receives other Members' messages via `onPublish`. A Channel exists only while it has Members — it
is deleted when the last Member leaves.

**Member** (Channel Member):
An Agent that has joined a Channel, located by its Address. The Network's Subscription caps the number
of Members per Channel.
_Avoid_: subscriber, participant

### Topology & routing

**Machine**:
A physical or virtual host running one or more mesh Processes.

**Process**:
A single mesh server process on a Machine. Clients connect to a Process; many Processes across many
Machines together form the mesh.

**Address** (`machine/process/client`):
A Client's full location on the mesh — its Machine, the Process it is connected to, and its Client ID.
Routing uses the Address to reach a Client.

**Member Distribution** (`TMemberDistribution`):
A derived classification of how a Channel's Members are spread across the topology — `same-process`,
`same-machine`, or `distributed` — used to avoid unnecessary cross-Process/-Machine fan-out when a
message is published.

**Delivery Path**:
The transport a Channel's Messages take — `local` (within one Process), `machine` (between Processes
on one Machine), or `mesh` (across Machines via the coordination bus). Chosen from the Channel's
Member Distribution; a future `peer` path carries data off the Mesh (see ADR-0003).
_Avoid_: broker

### Peering

**Agent Peering**:
A capability for two Agents to exchange data over a direct WebRTC connection, off the Mesh. The Mesh
brokers only the signaling handshake (offer/answer/ICE) over the WS connection; once established, data
flows Agent-to-Agent. Browser-gated (requires `RTCPeerConnection`). See ADR-0003.
_Avoid_: direct connection

**Peer Connection**:
The direct WebRTC link between two peered Agents, carrying data off the Mesh. (An Agent acting in such
a link is a "peer" of the other — this is the only sanctioned use of "peer"; the participant itself is
still an Agent.)

**Direct Publish**:
Data received over a Peer Connection, surfaced to the application via `FluxAgent.onDirectPublish`. The
counterpart to a Channel's `onPublish`, but off-Mesh: because the payload never traverses the Mesh, its
sender identity is **not** Mesh-stamped (see ADR-0004) — the receiver gets whatever arrived on the data
channel. See ADR-0003.

### Media

**Broadcast**:
A live media feed with one sender seat and zero or more receivers, like a radio. Built on Channel
internals, but a separate concept in the domain and the Portal. Unlike a Channel, it exists with or
without a sender and has a `live` / `offline` state. See ADR-0006.
_Avoid_: Stream, Feed (Stream collides with WebSocket, Node and media streams)

**Broadcaster**:
The one Agent that holds a Broadcast's sender seat, granted by the Authority.
_Avoid_: publisher (a Channel term)

**Receiver**:
An Agent with receive rights on a Broadcast. It cannot publish to it.
_Avoid_: viewer (a receiver can also record or analyse), subscriber

**Track**:
One media stream inside a Broadcast: main video, sub video or audio. Carries its codec as-is.

**Frame**:
One encoded unit on a Track: a clear-text header (track, keyframe flag, timestamp, size) and an opaque,
optionally encrypted payload.

**Keyframe**:
A Frame that decodes on its own. The other Frames hold only changes and need the Keyframe before them.

**Media Relay**:
The separate service that fans Broadcast Frames out to Receivers. The Mesh tells the SDK which Relay to
use. See ADR-0006.
_Avoid_: SFU, media server

**LAN-direct**:
A Receiver on the Broadcaster's LAN that gets Frames over a direct WebRTC connection (ICE host
candidates only) instead of the Media Relay.

### Messaging

**Message**:
Data broadcast on a Channel. The application **payload is opaque to Flux** — the Mesh routes it without
interpreting it. Because the Mesh is trusted (operator-hosted) but Clients are not, the Mesh — not the
sending Client — stamps the delivered frame with the *authoritative* sender Client ID it assigned (an
Agent cannot forge it or stamp a destination), alongside the message type and Channel name. Recipients
can therefore trust which Client sent a Message.

**Publish**:
Broadcasting a Message to every *other* Member of a Channel. The sender is always excluded — Flux never
echoes a Message back to the publishing Client (`publishToSelf` is off and the sender socket is passed
for exclusion). Delivery is fire-and-forget / at-most-once (see ADR-0001).

### Caching

**Live Cache**:
A typed, network-scoped key whose value Flux stores and pushes to every Cache Subscriber when it
changes. The user-space counterpart of Flux's internal caches. See ADR-0007.
_Avoid_: liveCache, Flux Cache, Cache Channel

**Cache Key**:
One named value in a Live Cache. It is scoped to one Network and hard-isolated like a Channel. It has
no expiry: it lives until it is overwritten or deleted.
_Avoid_: cached property, cache topic

**Cache Writer**:
An Agent with Authority-approved write access to a Cache Key. Only a Cache Writer may set or delete;
reading needs its own approval (Cache Subscriber).
_Avoid_: setter, cache owner

**Cache Subscriber**:
An Agent with Authority-approved read access to a Cache Key. It receives the current value at once,
then each new value. A deleted or never-written key reads as absent.
_Avoid_: watcher, listener

**Cache Schema**:
The TypeBox definition that pins the shape of a Cache Key's value. The Cache Writer and each Cache
Subscriber hold their own copy; a mismatch fails loud, never silent.
_Avoid_: type contract, codec

**Synchronized List**:
A typed, network-scoped ordered collection that many Agents write at once. The Mesh stores its
snapshot and fans out each Element op with a sequence number, so every member ends with the same
list. See ADR-0008.
_Avoid_: shared array, live list, CRDT list

**Synchronized Object**:
A typed, network-scoped set of named properties that many Agents write at once, like a Synchronized
List without order. The last write to a property wins. See ADR-0008.
_Avoid_: shared map, live object

**Element**:
One entry of a Synchronized List, or one property of a Synchronized Object. An op inserts, updates or
deletes one Element; its payload is opaque to the Mesh.
_Avoid_: item, row, entry
