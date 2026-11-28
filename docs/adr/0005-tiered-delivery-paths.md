# Per-peer Delivery Paths: in-process, Unix socket, and Redis — never a broadcast

A Channel's messages travel a **Delivery Path** chosen per publish from the Channel's Member
Distribution: Members on the publishing Process are served by the in-process topic publish;
Members on other Processes of the same Machine by a direct Unix-socket link between the two
Processes (a Redis hop per peer as fallback when no socket can be established); and Members on
other Machines by one publish on the Channel's own Redis channel, received only by Processes
that hold local Members. The Mesh never broadcasts a Channel's messages to Processes without
Members. The Client-facing contract of a publish is unchanged: fire-and-forget, sender excluded.

Sequence numbers and duplicate suppression make path *switching* loss-free: the Mesh already stamps
every delivered frame with the authoritative sender Client ID (ADR-0004); it additionally stamps a
per-sender sequence number, and during a Member Distribution flip the publishing Process briefly
sends on both the old and the new path while receivers drop duplicates by `(sender, sequence)`.
The result is at-least-once with idempotent delivery across switches — one Member joining remotely
never degrades the path or the delivery quality of the Members already present. The at-most-once
ceiling against process crashes and network splits remains, as ADR-0001 records; fixing that needs
durable queues, which stay deferred.

Direct (point-to-point) messages and RPC adopt the same three paths, replacing the temporary
"route same-Machine hops through Redis" stand-ins that `OutgoingMessageRouter` and
`ProcessMessageRouter` carry today. A fourth path — `peer`, off the Mesh over WebRTC — is future
work under ADR-0003 and out of scope here.

## Considered Options

- **One remote transport per publish** (UDS while a Channel is `same-machine`, Redis once it is
  `distributed`): rejected — a single remote Member would drag every same-Machine Member onto the
  slower Redis path, so one join degrades delivery for everyone already present.
- **Coordination barriers on Distribution flips** (no switch takes effect until all Processes
  confirm): rejected — a synchronous round-trip on the hot path to buy a guarantee Flux does not
  promise. Overlap-plus-dedupe achieves loss-free switching without blocking joins or publishes.
- **Loopback TCP for the machine path**: rejected — slower than a Unix socket and still needs a
  shared network namespace between containers; the Redis fallback covers isolated setups better.
- **Shared-memory ring buffer for the machine path**: deferred per ADR-0001 — only if profiling
  shows the Unix-socket path is the bottleneck.

## Consequences

- Publishing Processes keep a locally synced cache of each Channel's Member Process addresses
  (fed by the join/leave events that already flow), so the publish path stays off the coordination
  bus.
- Receivers keep a small per-sender dedupe window; duplicates may occur inside a flip window and
  are suppressed, not avoided.
- Self-hosters whose Processes cannot share a socket directory keep today's Redis behavior — the
  machine path is an upgrade, never a requirement.
