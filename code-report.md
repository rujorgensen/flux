## Fallow: 133 issues found

### Unused files (37)

- `apps/backend/mesh/build.js`
- `apps/backend/portal/build.js`
- `apps/backend/portal/src/repository/user.repository.ts`
- `apps/backend/portal/src/utils/proxy.fn.ts`
- `apps/backend/relay/build.js`
- `apps/demo/src/auth-settings.ts`
- `apps/demo/src/client-a/main-a.ts`
- `apps/demo/src/client-a/main-activity.ts`
- `apps/demo/src/client-a/main-authority.ts`
- `apps/demo/src/client-a/main-b.ts`
- `apps/demo/src/client-a/main-settings.ts`
- `apps/demo/src/client-a/styles.css`
- `apps/demo/src/client-a/web-rtc.ts`
- `apps/demo/src/definitions.ts`
- `apps/demo/src/flux-url.ts`
- `apps/demo/src/http.server.ts`
- `apps/demo/src/network-id.ts`
- `apps/demo/src/server-a/main.ts`
- `apps/frontend/portal/src/app/data/flux/channels.service.fn.ts`
- `packages/flux/agent/src/lib/connector/rpc/NOT-USED-network-authority.class.ts`
- `packages/flux/agent/src/lib/connector/state-machines/connect-to-remote-client.ts`
- `packages/flux/agent/src/lib/flux-interface.class.ts`
- `packages/flux/agent/src/lib/route-transport-coordinator.ts`
- `packages/flux/agent/src/lib/utils/obscuring/decrypt.utils.ts`
- `packages/flux/authority/src/lib/connector/rpc/NOT-USED-network-authority.class.ts`
- `packages/flux/authority/src/lib/connector/state-machines/connect-to-remote-client.ts`
- `packages/flux/authority/src/lib/flux-interface.class.ts`
- `packages/flux/authority/src/lib/flux-remote-client.class.ts`
- `packages/flux/authority/src/lib/low-level-com/web-rtc/ice-connection.ts`
- `packages/flux/authority/src/lib/route-transport-coordinator.ts`
- `packages/flux/authority/src/lib/utils/obscuring/decrypt.utils.ts`
- `packages/flux/authority/src/lib/utils/obscuring/encyprt.utils.ts`
- `packages/flux/authority/src/lib/utils/obscuring/shared.utils.ts`
- `packages/flux/mesh/build.js`
- `packages/flux/mesh/src/routing/incomming-message-router.class.ts`
- `packages/flux/mesh/src/routing/redis/network-agent.redis.ts`
- `prisma/flux/seed.ts`

### Unused exports (7)

- `apps/backend/portal/src/_services/broadcasts.service.ts`
  - :34 `BroadcastsService`
- `apps/backend/portal/src/_services/dragonfly-load-history.service.ts`
  - :8 `DRAGONFLY_LOAD_RETENTION_MS`
- `apps/backend/portal/src/api/networks/networks.controller.ts`
  - :14 `apiRoutes`
- `libs/backend/features/network/src/index.ts`
  - :6 `NetworkTokenService` (re-export)
- `libs/flux/relay/src/lib/relay-ticket.ts`
  - :36 `RELAY_TICKET_TTL_SECONDS`
- `libs/flux/shared/media/src/lib/frame.ts`
  - :34 `FRAME_FORMAT_VERSION`
- `libs/flux/shared/types/src/lib/client-id.type.ts`
  - :4 `NANOID_ALPHABET`

### Unused type exports (4)

- `apps/backend/portal/src/_services/broadcasts.service.ts`
  - :17 `IPortalBroadcast`
- `apps/frontend/portal/src/app/pages/dragonfly-info/dragonfly-load.fn.ts`
  - :5 `ICpuSample`
- `libs/flux/relay/src/lib/relay-ticket.ts`
  - :17 `IRelayTicket`
- `packages/flux/mesh/src/auth/auth.ts`
  - :41 `TTokenPayloadJWT`

### Unused dependencies (14)

- `@elysiajs/cors` (`apps/backend/mesh/package.json`; imported in `apps/backend/portal`)
- `@elysiajs/swagger` (`apps/backend/mesh/package.json`; imported in `apps/backend/portal`)
- `@prisma/adapter-pg` (`apps/backend/mesh/package.json`)
- `elysia` (`apps/backend/mesh/package.json`; imported in `apps/backend/portal`)
- `jsonwebtoken` (`apps/backend/mesh/package.json`; imported in `apps/backend/portal`)
- `nanoid` (`apps/backend/mesh/package.json`; imported in `apps/backend/portal`)
- `werift` (`apps/backend/mesh/package.json`)
- `@prisma/adapter-pg` (`apps/backend/portal/package.json`)
- `better-auth` (`apps/backend/portal/package.json`; imported in `apps/frontend/portal`)
- `@prisma/adapter-pg` (`apps/frontend/portal/package.json`)
- `daisyui` (`apps/frontend/portal/package.json`)
- `@angular/forms`
- `@angular/router`
- `chart.js`

### Unused devDependencies (6)

- `@tailwindcss/vite` (`apps/frontend/portal/package.json`)
- `@angular/language-service`
- `@nx/plugin`
- `dprint`
- `open-cli`
- `vite-tsconfig-paths`

### Unused class members (53)

- `apps/backend/portal/src/_services/redis-status.service.ts`
  - :72 `RedisStatusService.offAlert`
- `apps/backend/portal/src/api/networks/tokens/create-network-token.fn.ts`
  - :27 `MaximumTokensReachedError.status`
- `apps/backend/portal/src/repository/network.repository.ts`
  - :37 `NetworkRepository.createNetwork`
  - :164 `NetworkRepository.readUserNetworks`
  - :261 `NetworkRepository.deleteNetwork`
- `libs/backend/features/network/src/lib/tokens/network-token.repository.ts`
  - :175 `NetworkTokenRepository.updateNetworkTokens`
- `libs/backend/features/network/src/lib/tokens/network-token.service.ts`
  - :42 `NetworkTokenService.createToken`
  - :105 `NetworkTokenService.countByNetworkId`
  - :117 `NetworkTokenService.findById`
  - :134 `NetworkTokenService.rotateOutAllExcept`
  - :158 `NetworkTokenService.deleteNetworkToken`
- `libs/core/redis/bun-wrapper/src/lib/bun-redis-client-wrapper.ts`
  - :50 `BunRedisClient.clone`
- `libs/flux/mesh/store/redis/network-agent/src/lib/network-agent-redis.service.ts`
  - :133 `NetworkAgentRedisService.readAgentByClientId`
  - :209 `NetworkAgentRedisService.onAgentThroughput`
  - :224 `NetworkAgentRedisService.onAgentCreated`
  - :237 `NetworkAgentRedisService.onAgentDeleted`
- `libs/flux/mesh/store/redis/network-authority/src/lib/network-authority-redis.service.ts`
  - :183 `NetworkAuthorityRedisService.onAuthorityCreated`
  - :196 `NetworkAuthorityRedisService.onAuthorityDeleted`
- `libs/flux/mesh/store/redis/network-channel/src/lib/network-channel.redis.service.ts`
  - :100 `NetworkChannelService.readNetworkChannelNames`
  - :304 `NetworkChannelService.onChannelCreate`
  - :317 `NetworkChannelService.onChannelUsage`
  - :344 `NetworkChannelService.onChannelStateChange`
  - :357 `NetworkChannelService.onChannelDelete`
- `libs/flux/shared/connection/src/lib/agent/flux-agent-network.class.ts`
  - :106 `FluxAgentNetworkConnection.connectToAgent`
- `libs/flux/shared/connection/src/lib/flux-broadcast.class.ts`
  - :267 `FluxBroadcast.requestVideoTrack`
- `libs/flux/shared/connection/src/lib/flux-network-channel.class.ts`
  - :42 `FluxNetworkChannel.onRevoked`
  - :49 `FluxNetworkChannel.revoke`
- `libs/flux/shared/connection/src/lib/flux-ws-connection.ts`
  - :413 `FluxWebSocketConnection.leaveBroadcast`
- `libs/flux/shared/utils/src/lib/eventemitter.ts`
  - :23 `EventEmitter.off`
- `libs/flux/shared/utils/src/lib/state-manager.util.ts`
  - :43 `StateManager.detachNetworkStateListener`
  - :61 `StateManager.detachWebRTCStateListener`
  - :80 `StateManager.detachDirectMessageListener`
- `packages/flux/agent/src/lib/flux-agent.class.ts`
  - :213 `FluxAgent.onWebRTConnectionState`
  - :222 `FluxAgent.onDirectPublish`
  - :234 `FluxAgent.onMessage`
- `packages/flux/agent/src/lib/flux-remote-client.class.ts`
  - :16 `FluxRemoteClient.callProcedure`
  - :26 `FluxRemoteClient.send`
- `packages/flux/authority/src/lib/connector/flux-client-data.class.ts`
  - :24 `FluxClientData.onMessage`
- `packages/flux/authority/src/lib/flux-authority-network.class.ts`
  - :47 `FluxAuthorityNetworkConnection.onAgentConnected`
  - :58 `FluxAuthorityNetworkConnection.onAgentDisconnected`
  - :70 `FluxAuthorityNetworkConnection.removeAgentFromChannel`
  - :83 `FluxAuthorityNetworkConnection.disconnectAgent`
- `packages/flux/mesh/src/_classes/web-rtc-client-interface.class.ts`
  - :34 `WebRTCClient.createOffer`
  - :47 `WebRTCClient.acceptOfferAndCreateAnswer`
  - :61 `WebRTCClient.acceptAnswer`
  - :74 `WebRTCClient.answerWasAccepted`
  - :93 `GlobalWebRTCClient.createOffer`
  - :120 `GlobalWebRTCClient.acceptAnswer`
- `packages/flux/mesh/src/_managers/authority.manager.ts`
  - :42 `AuthorityManager.kick`
- `packages/flux/mesh/src/business-logic/channels/channel-manager.class.ts`
  - :148 `NetworkChannelManager.readNetworkChannelMemberAddresses`
- `packages/flux/mesh/src/register/network-agent.service.ts`
  - :37 `NetworkAgentService.registerAgent`
  - :117 `NetworkAgentService.resolveClientAddressByUid`
- `packages/flux/mesh/src/routing/redis/redis-connection.class.ts`
  - :441 `RedisConnection.unsubscribe`

### Unresolved imports (4)

- `apps/demo/index.html`
  - :1 `/src/main.ts`
- `apps/frontend/portal/src/styles.scss`
  - :1 `./tailwindcss`
  - :2 `https:                                                                                                                         \n\n@plugin`
  - :4 `daisyui`

### Unlisted dependencies (4)

- `@prisma/adapter-pg`
- `better-auth`
- `elysia`
- `ms`

### Unlisted binaries (1)

- `caddy` used in `package.json:36`

### Circular dependencies (2)

- `libs/backend/features/network/src/index.ts` → `libs/backend/features/network/src/lib/tokens/network-token.service.ts` → `packages/flux/mesh/src/index.ts` → `packages/flux/mesh/src/main.ts` → `packages/flux/mesh/src/_routes/auth/network-authority.post.route.ts` → `libs/backend/features/network/src/index.ts`
- `libs/flux/shared/ws/src/index.ts` → `libs/flux/shared/ws/src/lib/ws-client.ts` → `libs/flux/shared/ws/src/index.ts`

### Unused component inputs (1)

- `apps/frontend/portal/src/app/pages/dashboard-home/dashboard-home.component.spec.ts`:71 `networkId` is declared but referenced nowhere in this component (remove it or use it)

_16 findings in unused files are hidden; use `--show-cascade` to list them._

