# The Mesh stores the last value of Live Cache keys in a dedicated Dragonfly instance

**Status: accepted, not implemented.**

Flux exposes a user-space **Live Cache**: a typed, network-scoped key whose value pushes to every
Cache Subscriber when it changes (see CONTEXT.md, "Caching"). A pure SDK cache over Channels cannot
serve the current value to a new subscriber — a Channel carries no history — so the Mesh writes every
value through to a store and serves the last value on subscribe. The store is a second Dragonfly
instance, separate from the coordination bus, so user writes cannot starve authorization.

## Decisions

- **Model.** A Live Cache is one Cache Key per topic, scoped to one Network and hard-isolated like a
  Channel. Reads and writes both need Authority approval, reusing the channel-authorization pattern
  (`authorizeChannelAccess`): `authorizeCacheSubscriber` and `authorizeCacheWriter`, and no callback
  means a refusal. The SDK splits the two roles into two handles: `cacheSubscriber()` reads and
  `cacheWriter()` writes. The Authority is asked when each handle opens, so a refusal rejects at once.
  A refused subscriber gets no value and no subscription, and the Mesh accepts a set or delete only on
  a socket with an approved writer for that key (FLUX-63, FLUX-66; RJ, 2026-12-16).
- **Write path.** A `set` lands in the cache Dragonfly, then the Mesh fans the value out to all Cache
  Subscribers. A `delete` fans out as absent. Writes serialize at the store like a Redis `SET`: the
  last write stays, and there is no conflict rule.
- **Read path.** Subscribe delivers the stored value at once, then each change. The SDK exposes one
  stream: the typed value, or `undefined` when the key is deleted or never existed. JSON cannot hold
  `undefined`, so the absent state cannot collide with real data. There is no separate
  create/update/delete event.
- **Types.** TypeBox is the only schema tool. The Cache Writer validates on `set`; each Cache
  Subscriber validates on receive. Both failures are loud, never silent. The Mesh never parses
  payloads — it stays transport-only (ADR-0002).
- **Limits.** One value may not exceed 1 MB, the cap for one message on the wire (FLUX-73). Keys have no expiry. Networks buy storage quota in GB,
  and cache traffic counts toward the network's data transfer allowance, like Broadcast transfer
  (ADR-0006).

## Considered options

- **SDK-only typed wrapper over Channels**: rejected. A new subscriber receives no current value, and
  the data dies with the last member. An API named "cache" that cannot answer "what is the value now"
  is a lie.
- **Mesh-side validation** (the Mesh registers the schema, compiles it, checks every write): rejected.
  It makes the Mesh understand user payloads and adds a denial-of-service surface. The subscriber's
  own check alone guarantees typesafe reads, so mesh-side checks buy almost nothing.
- **The coordination Dragonfly as the cache store**: rejected. User data would grow without limit
  (no expiry) in the store that authorizes connections; one network could slow every network. The
  owner chose a separate instance plus a purchased GB quota.
- **Key expiry (TTL)**: rejected by the owner. Keys live until overwritten or deleted; the GB quota
  bounds growth.

## Consequences

- A self-hosted deployment gets a second Dragonfly next to the coordination bus, wired by an
  environment variable, from the same compose file.
- The Portal must sell and meter GB storage quota per network, and count cache bytes in the transfer
  allowance.
- The Portal's Live Cache page shows each key and collection with its size and its listeners now
  (FLUX-76). Each Mesh Process counts its own share in the coordination Dragonfly
  (`networks/{id}/live-listeners`), and the share of a crashed Process is taken off with its other
  orphans.
- ADR-0002's "stateless beyond Dragonfly" line still holds, but the Mesh now owns two stores with
  different trust levels: coordination data it controls, and user cache data it only hosts.
