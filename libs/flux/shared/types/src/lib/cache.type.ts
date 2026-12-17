/**
 * The Live Cache (ADR-0007): a typed, network-scoped key whose value the Mesh
 * stores in the cache Dragonfly and pushes to every Cache Subscriber.
 *
 * Wire format, colon-joined like the Channel and Broadcast messages:
 *   Agent → Mesh:  c-join:{key}              subscribe: current value, then updates
 *                  c-leave:{key}             unsubscribe
 *                  c-wr:{key}                open a Cache Writer: the Authority approves once
 *                  c-set:{key}:{json}        write a value (1 MB at most; needs a writer)
 *                  c-del:{key}               delete the key (needs a writer)
 *   Mesh → Agent:  c-cur:{key}:{json|}       the current value on join; no payload = absent
 *                  c-wok:{key}               the writer is approved
 *                  c-upd:{key}:{json}         a Cache Writer set the key
 *                  c-gone:{key}              the key was deleted
 *                  c-err:{op}:{key}:{reason}  a request failed
 *
 * The payload is opaque to the Mesh. The sender and the receiver validate it
 * against their own TypeBox schema; a mismatch fails loud, never silent.
 */

export type TCacheKeyName = string & { __brand: 'cache-key-name'; };

export class InvalidCacheKeyNameError extends Error {}

/**
 * Validates a Cache Key name and throws an error if it is invalid.
 *
 * The same rules as a Channel name: letters, numbers and dashes, no colons or
 * slashes, at most 100 characters.
 */
export const validateCacheKeyNameOrThrow = (
	keyName: string,
): keyName is TCacheKeyName => {
	if (keyName.includes(':')) {
		throw new InvalidCacheKeyNameError('Cache key name cannot contain :');
	}

	if (keyName.includes('/')) {
		throw new InvalidCacheKeyNameError('Cache key name cannot contain /');
	}

	if (!/^[A-Za-z0-9-]+$/.test(keyName)) {
		throw new InvalidCacheKeyNameError('Cache key name can only contain letters, numbers and dashes (\'-\')');
	}

	if (keyName.length > 100) {
		throw new InvalidCacheKeyNameError('Cache key name cannot be longer than 100 characters');
	}

	return true;
};

/**
 * One value, one collection element, and one message on the wire are at most 1 MB
 * (ADR-0007, FLUX-73). The Mesh's socket limit adds MESSAGE_ENVELOPE_BYTES for the prefix.
 */
export const MAX_CACHE_VALUE_BYTES = 1024 * 1024;

/** Room for a message's prefix (type, key, element id and position) on top of the value. */
export const MESSAGE_ENVELOPE_BYTES = 8 * 1024;

/** The requests a Client sends to the Mesh. */
export type TCacheOperation = 'c-join' | 'c-leave' | 'c-wr' | 'c-set' | 'c-del';

/**
 * Callback to authorize a Cache Subscriber (ADR-0007): the Authority answers for
 * each Cache Key when an Agent joins it. Without one, the Authority refuses every subscriber.
 */
export type TCacheSubscriberAuthCallback<M> = (
	keyName: TCacheKeyName,
	identification: M,
) => Promise<boolean>;

/**
 * Callback to authorize a Cache Writer (ADR-0007): the Authority answers for
 * each Cache Key when an Agent opens a writer. Without one, the Authority refuses every write.
 */
export type TCacheWriterAuthCallback<M> = (
	keyName: TCacheKeyName,
	identification: M,
) => Promise<boolean>;

/** Why a cache request failed. */
export type TCacheErrorReason =
	'value-too-large'
	| 'not-authorized'
	| 'quota-exceeded';

export const CACHE_ERROR_VALUE_TOO_LARGE: TCacheErrorReason = 'value-too-large';
export const CACHE_ERROR_NOT_AUTHORIZED: TCacheErrorReason = 'not-authorized';
export const CACHE_ERROR_QUOTA_EXCEEDED: TCacheErrorReason = 'quota-exceeded';
