/**
 * Synchronized collections (ADR-0008): a Synchronized List or Object that many
 * Agents write at once. The Mesh applies element ops to a stored snapshot in the
 * cache Dragonfly and fans every applied op out with the next sequence number.
 *
 * Wire format, colon-joined like the Live Cache messages:
 *   Agent → Mesh:  sc-open:{name}                              open: the Authority answers once, then sc-snap
 *                  sc-close:{name}                             stop receiving ops
 *                  sc-read:{name}                              send the snapshot again (repair)
 *                  sc-hash:{name}                              send the snapshot hash (convergence check)
 *                  sc-op:{name}:{code}:{id}:{pos}:{payload}    one element op (needs an open collection)
 *   Mesh → Agent:  sc-snap:{name}:{seq}:{hash}:{last}:{elements} one page of the snapshot; elements = JSON
 *                                                              [[id, pos, payload], …], about 1 MB at most;
 *                                                              last = 1 on the final page, else 0
 *                  sc-hash:{name}:{seq}:{hash}                 the snapshot hash at that sequence number
 *                  sc-op:{name}:{seq}:{code}:{id}:{pos}:{payload}  an applied op, to every member, the writer too
 *                  sc-err:{op}:{name}:{reason}[:{id}]          a request failed; a refused op names its element
 *
 * The Mesh reads the op envelope (code, id, position) and never parses the payload.
 * An empty segment is an absent value: `pos` on an update or delete, `payload` on a delete.
 */
import type { TCacheErrorReason } from './cache.type';

export type TCollectionName = string & { __brand: 'collection-name'; };

/** An element id: SDK-owned in a List, the property name in an Object. */
export type TElementId = string & { __brand: 'element-id'; };

/**
 * The op codes. Insert stores the element at `pos` (it replaces an element with
 * the same id); update replaces the payload and keeps the position, and is
 * dropped when the id is absent; delete removes the element.
 */
export type TElementOpCode = 'i' | 'u' | 'd';

export const ELEMENT_INSERT: TElementOpCode = 'i';
export const ELEMENT_UPDATE: TElementOpCode = 'u';
export const ELEMENT_DELETE: TElementOpCode = 'd';

/** One element of a snapshot: id, position (empty in an Object) and the opaque payload. */
export type TSnapshotElement = [id: TElementId, pos: string, payload: string];

/** An op as the Mesh applied it, with its sequence number. */
export interface IAppliedElementOp {
	readonly seq: number;
	readonly code: TElementOpCode;
	readonly id: TElementId;
	readonly pos: string;
	readonly payload: string;
}

/** Why a collection request failed. The same reasons as the Live Cache. */
export type TCollectionErrorReason = TCacheErrorReason | 'not-open' | 'snapshot-too-large';

export const COLLECTION_ERROR_NOT_OPEN: TCollectionErrorReason = 'not-open';
export const COLLECTION_ERROR_SNAPSHOT_TOO_LARGE: TCollectionErrorReason = 'snapshot-too-large';

/**
 * Callback to authorize a collection (ADR-0008): the Authority answers once per
 * Agent and collection, when it opens. Without one, every open is refused.
 */
export type TCollectionAuthCallback<M> = (
	collectionName: TCollectionName,
	identification: M,
) => Promise<boolean>;

export class InvalidCollectionNameError extends Error {}

/**
 * Validates a collection name and throws an error if it is invalid. The same
 * rules as a Cache Key: letters, numbers and dashes, at most 100 characters.
 */
export const validateCollectionNameOrThrow = (
	name: string,
): name is TCollectionName => {
	if (!/^[A-Za-z0-9-]{1,100}$/.test(name)) {
		throw new InvalidCollectionNameError('Collection name can only contain letters, numbers and dashes (\'-\'), at most 100 characters');
	}

	return true;
};

/** An element id: letters, numbers, `_` and `-`, at most 100 characters. */
export const isElementId = (
	id: string,
): id is TElementId => /^[A-Za-z0-9_-]{1,100}$/.test(id);

/**
 * A list position: digits and letters only, so it sorts as a plain string. At most 1,000
 * characters: about 6,000 inserts at one place before that place is full.
 */
export const isElementPosition = (
	pos: string,
): boolean => /^[0-9A-Za-z]{0,1000}$/.test(pos);

// ****************************************************************************
// *** Snapshot hash
// ****************************************************************************

// FNV-1a, 32 bit, over the UTF-16 code units.
const fnv1a = (
	text: string,
): number => {
	let hash: number = 0x811c9dc5;

	for (let i: number = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}

	return hash >>> 0;
};

/** The hash of one element. XOR them to get the hash of a collection. */
export const hashElement = (
	id: string,
	pos: string,
	payload: string,
): number => fnv1a(`${id}\u0000${pos}\u0000${payload}`);

/**
 * The snapshot hash (ADR-0008): the XOR of the element hashes, so it does not
 * depend on the order of the elements, and the Mesh and the SDK compute the same
 * value. Eight hex digits.
 */
export const hashElements = (
	elements: Iterable<TSnapshotElement>,
): string => {
	let hash: number = 0;

	for (const [id, pos, payload] of elements) {
		hash ^= hashElement(id, pos, payload);
	}

	return (hash >>> 0).toString(16).padStart(8, '0');
};

// ****************************************************************************
// *** Wire parsing
// ****************************************************************************

/**
 * Splits `{code}:{id}:{pos}:{payload}` into its parts, or returns undefined when
 * the envelope is invalid. The payload is the rest and may contain colons.
 */
export const parseElementOp = (
	text: string,
): Omit<IAppliedElementOp, 'seq'> | undefined => {
	const parts: string[] = text.split(':', 3);

	if (parts.length < 3) {
		return undefined;
	}

	const [code, id, pos] = parts as [string, string, string];

	if (
		((code !== ELEMENT_INSERT) && (code !== ELEMENT_UPDATE) && (code !== ELEMENT_DELETE))
		|| !isElementId(id)
		|| !isElementPosition(pos)
	) {
		return undefined;
	}

	return {
		code,
		id,
		pos,
		payload: text.slice(code.length + id.length + pos.length + 3),
	};
};
