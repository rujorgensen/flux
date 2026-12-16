/**
 * The snapshot of each synchronized collection (ADR-0008), in the cache
 * Dragonfly: one hash per collection, `:flux:collection/{networkId}/{name}`.
 *
 *   {elementId}  `{pos}:{payload}`, the payload opaque and never parsed
 *   #seq         the sequence number of the last applied op
 *   #bytes       the stored bytes of the elements, for the storage quota
 *
 * An element id cannot start with `#`, so the two counters never collide.
 */

import {
	COLLECTION_OP,
	type IAppliedElementOp,
	type TCollectionName,
	type TElementId,
	type TElementOpCode,
	type TNetworkId_S,
	type TSnapshotElement,
} from '@flux/shared/types';
import type { RedisClient } from 'bun';

const keyOf = (
	networkId: TNetworkId_S,
	name: TCollectionName,
): string => `:flux:collection/${networkId}/${name}`;

// Applies one op and moves the counters as one atomic step, so the sequence
// numbers follow the order the snapshot saw. Returns {seq, bytes}, or {0, 0}
// when the op changes nothing (an update or delete of an absent id): it then
// takes no sequence number and is not fanned out.
// `KEYS[1]` = the hash, `ARGV` = code, id, pos, payload.
const APPLY_SCRIPT: string = [
	'local key, code, id, pos, payload = KEYS[1], ARGV[1], ARGV[2], ARGV[3], ARGV[4]',
	'local old = redis.call("HGET", key, id)',
	'if (code ~= "i") and (not old) then',
	'	return {0, 0}',
	'end',
	'local size = 0',
	'if code == "d" then',
	'	redis.call("HDEL", key, id)',
	'else',
	'	if code == "u" then',
	'		pos = string.match(old, "^([^:]*):")',
	'	end',
	'	local value = pos .. ":" .. payload',
	'	redis.call("HSET", key, id, value)',
	'	size = #value',
	'end',
	'local bytes = redis.call("HINCRBY", key, "#bytes", size - (old and #old or 0))',
	'return {redis.call("HINCRBY", key, "#seq", 1), bytes}',
].join('\n');

/** The stored collection: its elements in no order, and the sequence number they reflect. */
export interface ISnapshot {
	readonly seq: number;
	readonly elements: TSnapshotElement[];
}

export class CollectionStore {

	constructor(
		private readonly _client: RedisClient,
	) {}

	/** Applies one op. Returns the new sequence number and stored bytes, or seq 0 when nothing changed. */
	public async apply(
		networkId: TNetworkId_S,
		name: TCollectionName,
		code: TElementOpCode,
		id: TElementId,
		pos: string,
		payload: string,
	): Promise<{ seq: number; bytes: number; }> {
		const [seq, bytes] = await this._client.eval(
			APPLY_SCRIPT,
			1,
			keyOf(networkId, name),
			code,
			id,
			pos,
			payload,
		) as [number, number];

		return { seq: Number(seq), bytes: Number(bytes) };
	}

	/** The whole collection, read in one step, so the elements match the sequence number. */
	public async read(
		networkId: TNetworkId_S,
		name: TCollectionName,
	): Promise<ISnapshot> {
		const fields: Record<string, string> = await this._client.hgetall(keyOf(networkId, name));
		const elements: TSnapshotElement[] = [];

		for (const [field, value] of Object.entries(fields)) {
			if (field.startsWith('#')) {
				continue;
			}

			const colon: number = value.indexOf(':');
			elements.push([field as TElementId, value.slice(0, colon), value.slice(colon + 1)]);
		}

		return { seq: Number(fields['#seq'] ?? 0), elements };
	}

}

/** The op message the Mesh fans out: `sc-op:{name}:{seq}:{code}:{id}:{pos}:{payload}`. */
export const appliedOpMessage = (
	name: TCollectionName,
	op: IAppliedElementOp,
): string => `${COLLECTION_OP}:${name}:${op.seq}:${op.code}:${op.id}:${op.pos}:${op.payload}`;
