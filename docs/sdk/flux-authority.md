# Flux Authority (`@persistica/flux-authority`)

An **Authority** authorizes Agents and Channels for a Network. It holds the Network Access Token and
must be online before any Agent can join. A Network may have several Authorities sharing the load.

Install: `npm i @persistica/flux-authority` (or `bun add @persistica/flux-authority`).

## Register an Authority

```ts
import { FluxAuthority } from '@persistica/flux-authority';

const authority = new FluxAuthority('my-network-id');

await authority.registerAuthority({
    networkAccessToken: process.env.NETWORK_ACCESS_TOKEN,       // the flx_… token, from the Portal
    authorizeAgentConnection: async (claim) => {                // return an identification string (e.g. a signed JWT)
        // Validate the claim; throw/reject to deny.
        return JSON.stringify({ allowAllChannels: true });
    },
    authorizeChannelAccess: async (channel, identification) => {
        // Return true to allow the Agent onto this channel.
        return true;
    },
});
```

## Broadcasts

A Broadcast is a live media feed with one Broadcaster seat and zero or more Receivers (ADR-0006).
The Authority creates it, and it lives until the Authority deletes it, also with no Members.

```ts
const connection = await authority.registerAuthority({
    // ...the callbacks above, plus:
    authorizeBroadcastAccess: async (broadcastName, identification) => {
        // Return 'broadcaster', 'receiver', or false to refuse.
        return identification === 'farm-camera' ? 'broadcaster' : 'receiver';
    },
});

await connection.createBroadcast('farm-cam');   // creating one that exists is not an error
await connection.deleteBroadcast('farm-cam');   // every Member gets the 'deleted' event
```

- Only one Agent holds the Broadcaster seat. Your latest `'broadcaster'` grant takes it over, so a Broadcaster that reconnects gets its seat back at once. Grant `'broadcaster'` to one Agent only.
- The Broadcast is `live` while the seat is held and `offline` otherwise. If a Mesh Process crashes, another Process frees its seats within a few minutes.
- Without `authorizeBroadcastAccess`, every Agent is refused.
- With a Media Relay, the SDK asks again every 2 minutes for each Member, to renew its Relay ticket. Keep the callback fast. If you stop granting a role, that Agent loses the Relay within 5 minutes (at once if its SDK is unchanged: the handle emits `removed`). A Broadcaster that lost the seat to a newer grant cannot take it back on the same socket: its handle emits `removed` with `Seat taken`.

## Live Cache reads and writes

Reading and writing a Live Cache key (ADR-0007) both need the Authority's approval. One callback
per role: `authorizeCacheSubscriber` when an Agent opens a Cache Subscriber
(`connection.cacheSubscriber`), and `authorizeCacheWriter` when it opens a Cache Writer
(`connection.cacheWriter`). Each is asked once per socket per key, and an approval stands for the
socket's life; to revoke, remove the Agent. A refusal is not kept, so the next open asks again.

```ts
const connection = await authority.registerAuthority({
    // ...the callbacks above, plus:
    authorizeCacheSubscriber: async (keyName, identification) => {
        // Return true to let this Agent read this cache key.
        return keyName.startsWith('farm-');
    },
    authorizeCacheWriter: async (keyName, identification) => {
        // Return true to let this Agent write this cache key.
        return identification === 'farm-controller';
    },
});
```

- Without `authorizeCacheSubscriber`, every subscriber is refused (`not-authorized`). Without
  `authorizeCacheWriter`, every writer is refused.
- A set or delete from an Agent without an approved writer is refused and does not call you.
- A write above the network's storage quota or transfer allowance answers `quota-exceeded`; the
  quotas come from the network's subscription.

## Synchronized collections

An Agent opens a Synchronized List or Object (ADR-0008) with one handle that reads and writes.
The Authority answers once per Agent and collection, when the handle opens:

```ts
const connection = await authority.registerAuthority({
    // ...the callbacks above, plus:
    authorizeCollection: async (name, identification) => name !== 'admin-notes' || identification === 'admin',
});
```

- Without `authorizeCollection`, every open is refused, as for the Live Cache.
- After a reconnect the Agent opens the collection again, and you are asked again.

## Agent sessions

The Authority sees the Agents of its Network connect and go, and can remove them.

```ts
const sessions = new Map<string, string>();   // address → your session ID

connection.onAgentConnected(({ address, claim }) => {
    // `claim` is the string that authorizeAgentConnection returned for this Agent.
    sessions.set(address, claim ?? '');
});
connection.onAgentDisconnected((address) => sessions.delete(address));

// The user logs out, or loses access:
connection.removeAgentFromChannel(address, 'room-42');   // the Agent stays connected
connection.disconnectAgent(address);                     // closes the Agent's socket
```

- `onAgentDisconnected` fires when the Agent disconnects, is kicked, or its Mesh Process dies.
- After `removeAgentFromChannel`, the Agent's channel handle emits `onRevoked`, and the SDK does not join the channel again after a reconnect. If the Agent joins again, `authorizeChannelAccess` is asked again.
- A kicked Agent waits 30 minutes before it reconnects.
- An Authority can only act on Agents of its own Network. The Mesh ignores other addresses.

## Notes

- `new FluxAuthority(networkId, options?)` takes the same `domain` / `secretKey` / `retries` options as the Agent. `domain` defaults to `https://mesh.persistica.io` and must point at the **Mesh**, not the Portal.
- `authorizeAgentConnection` receives the Agent's claim and returns an identification string that is later passed to `authorizeChannelAccess`. Use a signed JWT in production.
- `registerAuthority` rejects on an invalid token. Wrap it in `try/catch` so a bad token does not crash the process silently.
- `authority.onNetworkState(cb)` — subscribe to connection state. `authority.disconnect()` to leave.
