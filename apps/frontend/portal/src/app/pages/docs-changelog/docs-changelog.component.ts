import {
	ChangeDetectionStrategy,
	Component,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';

interface ChangelogEntry {
	version: string;
	date: string;
	tag: 'major' | 'minor' | 'patch' | 'pre-release';
	highlights: string[];
	added?: string[];
	changed?: string[];
	fixed?: string[];
}

@Component({
	selector: 'app-docs-changelog',
	imports: [
		CommonModule,
		RouterLink,
	],
	templateUrl: './docs-changelog.component.html',
	styleUrls: ['./docs-changelog.component.css'],
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DocsChangelogPageComponent {

	protected readonly entries: ChangelogEntry[] = [
		{
			version: '0.0.77',
			date: '2026-12-22',
			tag: 'patch',
			highlights: [
				'A sign-on that a proxy answers with an empty body is tried again, and the Mesh no longer keeps records of Authorities that left (FLUX-84).',
			],
			added: [
				'Portal: the DragonFly admin page also shows the instance of the Live Cache. Set FLUX_CACHE_REDIS_URL on the Portal, as on the Mesh.',
				'Portal: the load graphs on the DragonFly admin page are at the top, with one line for each instance.',
			],
			fixed: [
				'Mesh: channel joins, Broadcasts, Live Caches and collections no longer ask an Authority of a stopped Mesh process. After a restart, many joins timed out for about a minute (FLUX-84).',
				'Portal: the DragonFly admin page showed the memory usage 100 times too low.',
				'flux-agent and flux-authority: a sign-on answer with status 200 and no ticket is a connection error, so the SDK retries. A proxy with no Mesh behind it can answer like that during a deploy (FLUX-84).',
				'Mesh: the record of an Authority goes away when the Authority leaves or its process dies. It stayed in Redis for ever (FLUX-84).',
			],
		},
		{
			version: '0.0.76',
			date: '2026-12-22',
			tag: 'minor',
			highlights: [
				'The Mesh limits sign-ons, sockets and messages, so one client cannot overload it (FLUX-84).',
			],
			added: [
				'Mesh: limits per client IP, per network and per socket. A new connection over a limit gets HTTP 429, and the SDK retries. A socket that sends too much gets one error message, then close code 1008. FLUX_MESH_LIMITS=log only logs (FLUX-84).',
				'Relay: FLUX_MEDIA_RELAY_PUBLIC_IP takes an IPv4 and an IPv6 address, with a comma between them (FLUX-84).',
			],
			changed: [
				'flux-agent, flux-authority and flux-lite: each retry delay is a random 50-100 % of the backoff, so clients do not all come back at the same moment after a Mesh restart (FLUX-84).',
				'Mesh: a sign-on body is at most 64 KiB, and a WebSocket upgrade with a bad ticket answers 401, not 500 (FLUX-84).',
			],
		},
		{
			version: '0.0.75',
			date: '2026-12-18',
			tag: 'minor',
			highlights: [
				'Breaking: the Live Cache codec superjson is now rich, an in-repo codec. Flux no longer depends on superjson (FLUX-82).',
			],
			changed: [
				'Breaking: defineLiveCache takes { codec: \'rich\' } instead of { codec: \'superjson\' }. rich carries Date, Map, Set, BigInt, RegExp, undefined fields and NaN or Infinity. Values stored with the superjson codec do not read back: write them again (FLUX-82).',
			],
		},
		{
			version: '0.0.74',
			date: '2026-12-18',
			tag: 'patch',
			highlights: [
				'flux-agent and flux-authority declare every package they import, so they install outside the Flux workspace (FLUX-81).',
			],
			fixed: [
				'flux-agent and flux-authority imported superjson and @sinclair/typebox without declaring them, so a project that installed them alone failed to resolve both. A publish check now fails on an undeclared import (FLUX-81).',
			],
		},
		{
			version: '0.0.73',
			date: '2026-12-17',
			tag: 'patch',
			highlights: [
				'A Live Cache key named totalBytes no longer resets the storage total of the network (FLUX-80).',
			],
			fixed: [
				'Mesh: the storage total sat in the same hash field as a key named totalBytes, so a write to that key reset the total and let a network store past its quota. The total now has a field no key name can take. The first write to a network after the update sums its stored entries again. A key delete is now one atomic step (FLUX-80).',
			],
		},
		{
			version: '0.0.72',
			date: '2026-12-17',
			tag: 'minor',
			highlights: [
				'The Portal has a Live Cache page: each Live Cache key and Synchronized collection, its size, and who listens to it now (FLUX-76).',
			],
			added: [
				'Portal: Dashboard → Live Cache shows how many keys and collections the network has, the size of each, the Cache Subscribers and Cache Writers of each key, and the open handles of each collection. The usage totals stay on the overview (FLUX-76).',
				'Mesh: each Process counts the listeners of each key and collection in the coordination Dragonfly. The share of a crashed or restarted Process is taken off (FLUX-76).',
			],
			fixed: [
				'Mesh: a collection close from a socket that did not open the collection no longer releases the topic of the other members.',
			],
			changed: [
				'Docs: LAN-direct needs host networking when the Broadcaster runs in a container (for example docker run --network host). On a bridge network, LAN viewers cannot reach the container address and stay on the Relay.',
			],
		},
		{
			version: '0.0.71',
			date: '2026-12-17',
			tag: 'patch',
			highlights: [
				'A Broadcaster no longer queues Frames without limit on a slow uplink: the delay stays at a few seconds (FLUX-77).',
			],
			fixed: [
				'flux-agent: when the send buffer to the Relay grows above 1 MiB, the video Tracks drop to their next keyframe, the main Track first, then the sub. Audio always flows, and a dropped Frame is not encrypted. The LAN path had this guard; the WebSocket and WebRTC paths did not (FLUX-77).',
			],
		},
		{
			version: '0.0.70',
			date: '2026-12-17',
			tag: 'patch',
			highlights: [
				'Usage moves to the dashboard overview: one panel shows the transfer allowance and the storage quota of the network.',
			],
			changed: [
				'Portal: the Usage page and its menu link are removed. The overview shows the plan, transfer this month split into Broadcast egress and Live Cache, and storage. The sizes per collection and Live Cache key move to a later Live Cache page (FLUX-76).',
			],
		},
		{
			version: '0.0.69',
			date: '2026-12-17',
			tag: 'patch',
			highlights: [
				'The Mesh answers 401 for a refused Agent claim, so flux-agent emits auth-error (FLUX-75).',
			],
			fixed: [
				'Mesh: when the Authority refuses an Agent claim, the Mesh answers 401, not 500. flux-agent then emits auth-error and stops, so the app can sign on again with a new claim. Mesh faults still answer 500, and the Agent retries them. No SDK update is necessary (FLUX-75).',
			],
		},
		{
			version: '0.0.68',
			date: '2026-12-17',
			tag: 'minor',
			highlights: [
				'The Portal has a Usage page: the transfer allowance this month and the storage quota, with the size of each Synchronized collection and Live Cache key (FLUX-64, FLUX-71).',
			],
			added: [
				'Dashboard, Usage: Broadcast egress and Live Cache and collection traffic against the one monthly allowance, and stored bytes against the quota, per network. GET /api/networks/:id/usage replaces /cache-usage.',
			],
			changed: [
				'Portal: every dashboard page has the same margins, usage bars are native meters that turn amber at 75 % and red at 90 %, charts use the page font, and the Broadcast card header is easier to read on a phone.',
			],
		},
		{
			version: '0.0.67',
			date: '2026-12-17',
			tag: 'minor',
			highlights: [
				'One value, one collection element, and one message on the wire are at most 1 MB (FLUX-73). The docs said 32 MB, but the Mesh closed the socket above 1 MB.',
			],
			changed: [
				'A Live Cache value or collection element above 1 MB throws value-too-large in the SDK, before it is sent. The Mesh refuses one that gets through.',
				'A Synchronized List may hold many elements: the Mesh sends a big snapshot in pages of about 1 MB and waits for the socket to drain between pages. The SDK loads it after the last page. A snapshot that fits one page keeps the 0.0.66 format.',
				'Breaking: without authorizeCollection, the Authority refuses every collection open, like the Live Cache. Add the callback to keep the 0.0.66 behaviour.',
			],
		},
		{
			version: '0.0.66',
			date: '2026-12-16',
			tag: 'minor',
			highlights: [
				'Synchronized Lists and Objects in the Agent SDK: typed collections that many Agents write at once, and every member ends with the same collection (ADR-0008, FLUX-69, FLUX-70).',
			],
			added: [
				'defineSynchronizedList(name, elementSchema) and defineSynchronizedObject(name, valueSchema) build the contract, with the Live Cache codecs.',
				'connection.synchronizedList(contract) opens one handle that reads (value stream, items) and writes (push, insertAt, updateAt, removeAt). connection.synchronizedObject(contract) has properties, set and delete. A local write shows at once and is confirmed when the Mesh sends it back.',
				'Convergence checks: ops apply in sequence order; a gap that stays open for 1 s, or a hash mismatch, reads the snapshot again. The hash check runs every hashCheckMs (60 s) or hashCheckOps (100), set on the contract.',
				'After a reconnect every collection opens again, the Authority is asked again, and the snapshot is read again.',
			],
		},
		{
			version: '0.0.65',
			date: '2026-12-16',
			tag: 'minor',
			highlights: [
				'Synchronized collections, Mesh side (ADR-0008, FLUX-67, FLUX-68): the Mesh stores a snapshot of each Synchronized List or Object and fans out element ops with sequence numbers. The Agent SDK handles follow.',
			],
			added: [
				'The Authority option authorizeCollection(name, identification) decides when an Agent opens a collection. Without it, every Agent may open.',
				'The Mesh applies insert, update and delete ops to a snapshot in the cache Dragonfly, in one atomic step per op, so every applied op takes the next sequence number. It serves the snapshot and its hash on open and on request.',
				'Limits reuse the Live Cache: one element is at most 1 MB (32 MB before FLUX-73), the snapshot counts toward the storage quota, and ops and snapshot serves count toward the transfer allowance.',
			],
		},
		{
			version: '0.0.64',
			date: '2026-12-16',
			tag: 'major',
			highlights: [
				'Live Cache reads now need the Authority\'s approval: the new authorizeCacheSubscriber callback decides when an Agent opens a Cache Subscriber (FLUX-66).',
			],
			changed: [
				'Breaking: the Authority option authorizeCacheWrite is renamed authorizeCacheWriter.',
				'Breaking: without authorizeCacheSubscriber, every Cache Subscriber is refused. cacheSubscriber() rejects with not-authorized, and a refused subscriber gets no value.',
				'The Mesh keeps an approval per socket per key, so a repeat join or a rejoin on the same socket does not ask again. A refused rejoin after a reconnect goes to the subscriber\'s onError.',
			],
		},
		{
			version: '0.0.63',
			date: '2026-12-16',
			tag: 'major',
			highlights: [
				'Live Cache roles: connection.cacheSubscriber() reads and connection.cacheWriter() writes. The Authority approves a writer when it opens (FLUX-63).',
			],
			changed: [
				'Breaking: connection.cache() is removed. cacheSubscriber(contract) has value, onError and leave; cacheWriter(contract) has set, delete and onError, and no value stream.',
				'cacheWriter() asks authorizeCacheWrite when it opens and rejects with not-authorized when the Authority refuses, instead of failing on the first set.',
				'The Mesh accepts a set or delete only on a socket with an approved writer for that key, and never asks the Authority for it.',
			],
		},
		{
			version: '0.0.62',
			date: '2026-12-16',
			tag: 'minor',
			highlights: [
				'Live Cache: typed, network-scoped keys whose value Flux stores and pushes live to every subscriber (ADR-0007, FLUX-57 to FLUX-61).',
			],
			added: [
				'defineLiveCache(key, schema, { codec }) builds one contract from the key and the TypeBox schema, so both ends derive their types from it. The codec is json (default) or superjson for Date, BigInt and undefined fields: Date in, Date out. A schema the codec cannot carry refuses to build.',
				'connection.cache(contract) opens the handle: the value stream answers with the stored value at once, then every change; undefined means the key is absent or deleted. set(value) checks the schema and throws at once on a bad shape; delete() answers undefined. Schema and decode failures fire onError with the raw payload and the stream stays alive.',
				'The Mesh stores every value in a dedicated Dragonfly (FLUX_CACHE_REDIS_URL) and delivers the current value on join. Writes need the new authorizeCacheWrite callback on the Authority; without it every write is refused.',
				'Quotas: one value is at most 1 MB (32 MB before FLUX-73); a network gets storage by subscription (FREE 1 GB, MEDIUM 10 GB, HIGH 100 GB) and written bytes count toward the transfer allowance shared with Broadcast egress. A write above either answers quota-exceeded. GET /api/networks/:id/cache-usage returns the usage.',
			],
		},
		{
			version: '0.0.61',
			date: '2026-12-16',
			tag: 'minor',
			highlights: [
				'Bun Agents get WebRTC with no setup: the Agent SDK supplies RTCPeerConnection itself (FLUX-54).',
			],
			added: [
				'A bun export condition in @persistica/flux-agent installs the werift polyfill, with werift as a dependency, so the WebRTC and LAN-direct Broadcast paths work without a manual installPolyfill call. A Node app never loads werift.',
				'An app that installed its own polyfill, or a runtime with a native RTCPeerConnection, keeps it.',
			],
			changed: [
				'The docs and the Portal camera tutorial no longer ask for the manual installPolyfill step.',
			],
		},
		{
			version: '0.0.60',
			date: '2026-12-16',
			tag: 'patch',
			highlights: [
				'The deployment sets the product mode, not the login method: a self-hosted instance clears its Broadcast limits (FLUX billing bug).',
			],
			fixed: [
				'The master-password login flag no longer marks the instance as self-hosted, so the billing page no longer says "no limits" while the Relay enforces the FREE limits.',
				'An explicit FLUX_SELF_HOSTED setting decides the mode. The default is self-hosted: the limits sync clears the limits of every network, so the Relay enforces none. Only the hosted SaaS sets FLUX_SELF_HOSTED=false and gets the limits of each subscription.',
			],
		},
		{
			version: '0.0.59',
			date: '2026-12-16',
			tag: 'minor',
			highlights: [
				'The Portal Broadcasts arrive over the live Flux connection: the browser no longer polls (FLUX-51).',
			],
			changed: [
				'The Mesh publishes every Broadcast state change as one network-wide event (broadcast-state), next to the per-Broadcast event for the joined Members.',
				'The Portal backend pushes the Broadcasts answer (the same as the REST API) on the internal network channel: at once on a state change, and every 3 s for the Relay stats while the network has Broadcasts. A network without Broadcasts sends nothing.',
				'The frontend reads once from the REST API for the first paint and then listens on the live channel, like the sidebar counts. A delete reads once again.',
			],
		},
		{
			version: '0.0.58',
			date: '2026-12-16',
			tag: 'minor',
			highlights: [
				'The Portal shows Broadcasts on the main dashboard and counts live Broadcasts in the sidebar (FLUX-50, FLUX-52).',
				'Delete a forgotten Broadcast by hand in the Portal, and list the Broadcasts from the Authority SDK (FLUX-51).',
			],
			added: [
				'A Broadcasts card on the main dashboard: the live count, and Relay egress against the month quota as a meter.',
				'The sidebar shows the number of live Broadcasts, like the other badges.',
				'The Broadcasts page offers a Delete on an offline Broadcast, with a confirm dialog. A live Broadcast belongs to its Authority, so the Portal refuses to delete it.',
				'listBroadcasts() in the Authority SDK returns every Broadcast of the Network with its live state, Receiver count and creation time. Needs Mesh 0.0.55 or later.',
			],
			changed: [
				'The Broadcasts page shows each limit next to its usage: meters for live Broadcasts and Relay egress, receivers as "2 of 5", and the ingest limit next to the main Track bitrate.',
			],
			fixed: [
				'The Dashboard menu stays open on the Broadcasts page.',
			],
		},
		{
			version: '0.0.57',
			date: '2026-12-16',
			tag: 'patch',
			highlights: [
				'flux-agent and flux-authority list nanoid as a dependency (FLUX-48).',
			],
			fixed: [
				'A filtered install (for example bun install --filter in a Docker build) no longer fails with Could not resolve: "nanoid".',
			],
		},
		{
			version: '0.0.55',
			date: '2026-12-14',
			tag: 'minor',
			highlights: [
				'The Media Relay shows its own load: CPU, memory, kbit/s and counts (FLUX-45).',
			],
			added: [
				'The Relay logs one line per stats interval: CPU percent, resident memory, total egress and ingest kbit/s, and the count of sockets, Broadcasts, Receivers and keyframe cache bytes.',
				'GET /health?verbose=1 on the Relay returns the last measurement as JSON. Plain /health still answers ok.',
			],
		},
		{
			version: '0.0.54',
			date: '2026-12-14',
			tag: 'minor',
			highlights: [
				'An Authority sees and controls the Agent sessions of a Network (FLUX-41).',
			],
			added: [
				'onAgentConnected and onAgentDisconnected: the Authority learns when an Agent joins or leaves.',
				'removeAgentFromChannel: the Authority removes an Agent from a Channel.',
			],
			fixed: [
				'disconnectAgent disconnects the Agent again, and checks the Network first (FLUX-41).',
				'The network API of the Portal answers only with a login and network membership (FLUX-39).',
			],
			changed: [
				'The repository uses the new formatter. No API changes (FLUX-17).',
			],
		},
		{
			version: '0.0.53',
			date: '2026-12-14',
			tag: 'patch',
			highlights: [
				'A Mesh Process registers at once, so a quick crash is cleaned up (FLUX-32).',
			],
			fixed: [
				'A Mesh Process that dies in its first seconds is no longer left behind (FLUX-32).',
			],
		},
		{
			version: '0.0.52',
			date: '2026-12-14',
			tag: 'patch',
			highlights: [
				'The heartbeat stays on when the first pong is missing (FLUX-19).',
			],
			fixed: [
				'The heartbeat no longer turns off when the first pong is missing (FLUX-19).',
			],
		},
		{
			version: '0.0.50',
			date: '2026-12-14',
			tag: 'minor',
			highlights: [
				'Network settings have a Danger zone for deleting a network (FLUX-18).',
			],
			added: [
				'The network settings of the Portal have a Danger zone: delete a network with a confirmation.',
			],
			fixed: [
				'The Portal no longer exits when a channel subscription times out at start (FLUX-34).',
				'A Receiver loses no Frames when its data channel fails: the Relay starts again at the last keyframe (FLUX-40).',
			],
		},
		{
			version: '0.0.49',
			date: '2026-12-14',
			tag: 'minor',
			highlights: [
				'A Receiver on the LAN of the sender gets the Frames directly, over WebRTC (FLUX-28).',
			],
			added: [
				'LAN-direct: the Receiver connects to the sender over the LAN, with the Relay as fallback.',
				'LAN-direct stats are reported by the sender and shown in the Portal.',
			],
		},
		{
			version: '0.0.48',
			date: '2026-12-14',
			tag: 'minor',
			highlights: [
				'Broadcast metering, limits, and a Broadcasts page in the Portal (FLUX-29).',
			],
			added: [
				'The Portal shows each Broadcast: the sender, its path, the bitrate and frame rate of each Track, and each Receiver.',
				'The Relay writes the monthly counters: egress bytes, receiver-minutes, and keyframe cache MB-hours.',
			],
			changed: [
				'Limits per subscription: concurrent Broadcasts, receivers per Broadcast, ingest bitrate, and monthly transfer.',
			],
		},
		{
			version: '0.0.46',
			date: '2026-12-14',
			tag: 'minor',
			highlights: [
				'Broadcasts: live video and audio over the Media Relay (FLUX-22, ADR-0006).',
			],
			added: [
				'Broadcast model: an Authority grants Broadcasts, and the sender holds the live seat (FLUX-24).',
				'Frames on the main, sub and audio Tracks, with a keyframe cache and drop rules for slow Receivers (FLUX-23).',
				'Media Relay: a separate service that sends the Frames from the sender to every Receiver (FLUX-25).',
				'WebRTC transport for the Relay, with an automatic WebSocket fallback (FLUX-26).',
				'The self-hosted compose file starts the Relay at /relay/ on the Mesh domain, with no setup (FLUX-35).',
				'New package @persistica/flux-rtsp (0.0.1): publish an IP camera as a Broadcast with ffmpeg and no re-encode. Tutorial 2 in the Portal docs shows how (FLUX-38).',
			],
			fixed: [
				'A secretKey encrypts the payloads of Messages again (FLUX-30).',
			],
		},
		{
			version: '0.1.0',
			date: '2025',
			tag: 'pre-release',
			highlights: [
				'Initial public release of the Flux platform.',
			],
			added: [
				'FluxMeshServer — the real-time mesh routing server.',
				'FluxAgent — client package for connecting to a mesh network.',
				'FluxAuthority — authentication and channel-authorization layer.',
				'Flux Portal — web dashboard for managing networks, authorities, agents, and channels.',
				'Network tokens for secure agent authentication.',
				'Real-time connected-agents and connected-authorities dashboards.',
				'Active channels overview in the Portal.',
				'Multi-network support: create and switch between up to 3 networks per account.',
				'Google OAuth sign-in via better-auth.',
				'Privacy Policy and Terms of Service pages.',
			],
		},
	];

}
