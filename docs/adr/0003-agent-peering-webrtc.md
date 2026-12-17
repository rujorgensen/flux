# Agent-to-Agent data may bypass the Mesh via a Mesh-brokered WebRTC Peer Connection

Two Agents can establish a direct WebRTC Peer Connection and exchange data off the Mesh; the Mesh
brokers only the signaling handshake (offer/answer/ICE) over the existing WS connection. It exists as
a high-throughput / low-latency escape hatch a developer can opt into (e.g. a video link) for data
that shouldn't traverse the Mesh's pub/sub fan-out.

WebRTC in Flux has three uses now:

- **Agent-to-Agent peering** (this ADR). Early and partial, see below.
- **LAN-direct Broadcasts** (ADR-0006, FLUX-28). Built and tested in Chrome and Bun, see below.
- **Agent-to-Relay media** (ADR-0006, FLUX-26). Built and tested in Chrome and Bun. Each Member of a
  Broadcast that has `RTCPeerConnection` gets its own Peer Connection to the Media Relay, so the
  Relay holds many peers at once. The signaling goes over the Member's WebSocket to the Relay, not
  over the Mesh. The offer and the answer carry all ICE candidates (no trickle), so there is no
  separate candidate exchange. The Relay advertises its public address as a host candidate, so no
  STUN or TURN server is needed. A data channel carries the Frames, in chunks of at most 64 KiB.

## LAN-direct Broadcasts

A Receiver of a Broadcast offers the Broadcaster a Peer Connection with no STUN or TURN server, so it
has ICE host candidates only. It connects only when the two can reach each other directly, which in
practice means one LAN. All the others stay on the Relay.

- **Signaling over the Relay, not the Mesh.** Both Members already have a socket to the Relay for the
  same Broadcast. The Relay forwards the offer to the Broadcaster and stamps it with the Receiver's
  address (`from`), so the Broadcaster knows who is asking without trusting the Receiver. It forwards
  the answer only to a Receiver of the same Broadcast. The Receiver sends the offer when it gets its
  first Frame from the Relay: then the Broadcaster is there to answer.
- **No trickle.** As on the Relay path, the offer and the answer carry all candidates.
- **Multi-peer.** The Broadcaster keeps one Peer Connection per LAN Receiver, keyed by its address, at
  most 16. It sends each one the same encrypted bytes as to the Relay: the video Track the Receiver
  wants, and audio. Each starts at a keyframe, and a Receiver that cannot keep up waits for the next one.
- **No gap.** The Receiver keeps the Relay's Frames until the first LAN keyframe, then switches and
  asks the Relay to pause. When the LAN path fails, it asks the Relay to resume; the Relay sends again
  from its cached keyframe, and the Receiver skips the Frames it already has. Off the LAN, the offer
  times out after 5 s and is tried again with backoff from 30 s to 10 minutes.
- **Outlives the Relay socket.** An open LAN path keeps working while the Relay socket reconnects.
- **Browsers hide host addresses** behind mDNS names. This still works between Chrome and a Bun
  Broadcaster: Chrome reaches the address in the Bun answer.
- **Host networking in a container.** With no STUN, the Broadcaster offers only its interface
  addresses. On a container bridge network, that is the container address, which the LAN cannot
  reach (PRIVA-806). A containerised Broadcaster needs host networking.

## Agent-to-Agent peering

**Status: early / partial.** The developer-facing path exists but is unfinished. Outbound sending
(`FluxRemoteClient.send`) and inbound delivery (`FluxAgent.onDirectPublish`) are wired end-to-end, but
the following remain open:

- **Single peer only.** One `ICEConnection` per Agent; `connectToAgent()` reuses it, so a second call
  clobbers the first. Multi-peer needs a `Map<clientUID, ICEConnection>`, as the Relay keeps one Peer
  Connection per Member.
- **No sender identity.** `onDirectPublish` delivers `(message)` without a `fromClientId` — per-peer
  identity depends on the multi-peer keying above.
- **No ICE candidate exchange.** `onicecandidate` only logs; candidates are never sent to the peer.
  The Relay path avoids this by waiting for ICE gathering to complete before it sends the offer; the
  same works here. Cross-network connections also need a TURN server.
- **Duplicated code.** The `authority` package carries its own `ICEConnection`; the inbound wiring
  landed in `agent` only. Both should be consolidated into `libs/flux/shared/connection`.

A future direction — not yet implemented — is for the Mesh to *automatically promote* qualifying Agents
onto a Peer Connection, giving them a higher data rate and offline capability while reducing load on
the Mesh.

## Consequences

- **Not browser-only.** Browsers have `RTCPeerConnection`. In Bun, werift supplies it: the Media
  Relay uses werift directly, and the Agent SDK installs werift's polyfill itself through a `bun`
  export condition, so a Bun app needs no setup. The Agent-to-Agent `ICEConnection` still checks for `RTCPeerConnection` and
  warns when it is missing.
- **Needs NAT traversal** (STUN/TURN) to connect Agents across networks. A Media Relay with a public
  address does not.
- **Invisible to the Mesh** — data on a Peer Connection is not seen by Member Distribution or
  Subscription limits, and not observable in Portal stats. Anything that must be metered or observed
  has to stay on the Mesh. Frames on a Relay Peer Connection pass through the Relay, which can meter
  them. LAN-direct Frames do not: the Broadcaster reports what it sends to each LAN Receiver, and the
  Portal shows it as self-reported, never billed.
