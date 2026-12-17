# Synchronized collections: id-keyed ops over a stored snapshot

**Status: accepted, implemented.**

Flux adds user-space **Synchronized Lists and Objects**: typed, network-scoped collections that many
Agents write at once. The Mesh fans out element-level operations and keeps a snapshot of each
collection in the cache Dragonfly (ADR-0007), so a new or reconnecting member reads the current
version at once.

## Decisions

- **Model.** One collection per name, scoped to a Network and hard-isolated like a Channel. Elements
  are typed by a TypeBox contract, like a Live Cache key. Any member may open a collection; the
  Authority answers once at open (default refuse, like the Live Cache), and the one handle then reads and writes freely.
  A second call gets the same handle.
- **Op set.** Insert, update, delete. The wire op addresses an element by an internal, SDK-owned id;
  the consumer never sees one. The consumer API stays positional (`updateAt`, `removeAt`): the SDK
  resolves the position against the local copy and sends the id op. Positional calls can race on
  intent; state always converges.
- **Convergence.** Ops are id-keyed and commutative: any application order gives the same
  collection. Last write wins on a same-id race. The Mesh applies each op to the stored snapshot, so
  ADR-0007's "the Mesh never parses payloads" narrows here: the Mesh interprets the op envelope
  (op code, element id), while element payloads stay opaque bytes.
- **Detection and repair.** Every op carries the collection's sequence number; a member that sees a
  gap re-reads the snapshot at once. Each member hashes its local copy and compares it with the
  Mesh's snapshot hash on join, on reconnect, and periodically (default about 60 s or 100 ops,
  adjustable on the contract); a mismatch triggers one full re-read.
- **Limits.** An element obeys the cache value cap (1 MB). A list may hold many elements; its snapshot goes to a member in pages of about 1 MB, so no message passes the cap. The snapshot bills against the GB
  storage quota; op traffic and snapshot serves count toward the monthly transfer allowance. No new
  limit types.

## Considered options

- **Pure op relay, no Mesh storage**: rejected. A Channel carries no history (ADR-0007), so a late
  joiner could never read the current version, and the name "synchronized" would lie.
- **Full-collection writes** (a Live Cache key with a list value): rejected. Concurrent writers lose
  elements — the last full write wins. This is the multi-writer case that justifies the feature.
- **Positional wire ops**: rejected. Ops do not commute; members diverge by design and the hash loop
  repairs forever.
- **CRDT merge**: rejected. Id-keyed ops with a stored snapshot are simpler and sufficient.

## Consequences

- The Mesh interprets one new envelope type; element payloads stay opaque.
- The Portal needs no new quota concept; a collection's snapshot size is a display, not a new limit.
- CONTEXT.md gains the terms Synchronized List, Synchronized Object and Element.
