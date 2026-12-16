/**
 * A Broadcast (ADR-0006): one Broadcaster seat, zero or more Receivers.
 */
export type TBroadcastName = string & { __brand: 'broadcast-name'; };

/** What the Authority grants an Agent on a Broadcast. */
export type TBroadcastRole = 'broadcaster' | 'receiver';

/** The client requests: create, delete and list (Authority), join and leave (Agent). */
export type TBroadcastOperation = 'b-create' | 'b-delete' | 'b-list' | 'b-join' | 'b-leave';

/** A list request names no Broadcast: it sends this in the name field. */
export const BROADCAST_LIST_ALL = '*';

/** One Broadcast of the network, as `listBroadcasts` returns it. */
export interface IBroadcastListEntry {
	readonly name: TBroadcastName;
	/** An Agent holds the Broadcaster seat. */
	readonly live: boolean;
	readonly receivers: number;
	/** ISO time; undefined for a Broadcast from before the Mesh stored it. */
	readonly createdAt: string | undefined;
}

/** `live` while an Agent holds the Broadcaster seat. */
export type TBroadcastState = 'live' | 'offline';

/** The same rules as a Channel name: letters, numbers and dashes, at most 100. */
export const isBroadcastName = (
	name: string,
): name is TBroadcastName => /^[A-Za-z0-9-]{1,100}$/.test(name);

export const isBroadcastRole = (
	role: unknown,
): role is TBroadcastRole => (role === 'broadcaster') || (role === 'receiver');
