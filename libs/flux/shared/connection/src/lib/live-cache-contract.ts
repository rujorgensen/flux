/**
 * The Live Cache contract (ADR-0007): one object holds the Cache Key name and
 * the TypeBox schema together, so both ends derive their types from it and a
 * wrong pairing cannot compile (Eden-style, as with Broadcast roles).
 *
 * The codec decides how a value travels:
 * - `json` (default): plain JSON. Fast, and enough for plain data.
 * - `superjson`: Date, Map, Set, BigInt, RegExp and undefined fields survive
 *   the round trip.
 *
 * `defineLiveCache` refuses a schema with types the codec cannot carry, at
 * definition time — in the build, not at runtime on a far-away subscriber.
 */

import { type Static, type TSchema } from '@sinclair/typebox';
import superjson from 'superjson';
import { compileCheck } from './live-cache-codec.fn';
import { type TCacheKeyName, MAX_CACHE_VALUE_BYTES } from '@flux/shared/types';

export type TLiveCacheCodec = 'json' | 'superjson';

export interface ILiveCacheOptions {
	codec?: TLiveCacheCodec;
}

export interface ILiveCacheContract<TKey extends TCacheKeyName, TValue> {
	readonly key: TKey;
	readonly codec: TLiveCacheCodec;
	/** Validates a decoded value against the schema. */
	readonly check: (value: unknown) => boolean;
	/** Encodes a value for the wire; throws loud on a bad value. */
	readonly encode: (value: TValue) => string;
	/** Decodes a wire payload; throws loud on a payload it cannot read. */
	readonly decode: (payload: string) => unknown;
}

export const defineLiveCache = <TKey extends TCacheKeyName, TSchemaType extends TSchema>(
	key: TKey,
	schema: TSchemaType,
	options?: ILiveCacheOptions,
): ILiveCacheContract<TKey, Static<TSchemaType>> => {
	const codec: TLiveCacheCodec = options?.codec ?? 'json';
	const check = compileCheck(schema, codec);

	return {
		key,
		codec,
		check: (value: unknown): boolean => check(value),
		encode: (value: Static<TSchemaType>): string => {
			if (!check(value)) {
				throw new Error(`Live Cache '${key}': the value does not match the schema of the contract`);
			}

			const payload: string = encodeValue(value, codec);

			// The Mesh closes a socket that sends a message above its limit: refuse here, loud.
			if (new TextEncoder().encode(payload).length > MAX_CACHE_VALUE_BYTES) {
				throw new RangeError(`Live Cache '${key}': value-too-large, the value is above ${MAX_CACHE_VALUE_BYTES} bytes`);
			}

			return payload;
		},
		decode: (payload: string): unknown => decodeValue(payload, codec),
	} as ILiveCacheContract<TKey, Static<TSchemaType>>;
};

// ****************************************************************************
// *** Encoding
// ****************************************************************************

const encodeValue = (
	value: unknown,
	codec: TLiveCacheCodec,
): string =>
	codec === 'superjson'
		? encodeWithSuperjson(value)
		: JSON.stringify(value);

const decodeValue = (
	payload: string,
	codec: TLiveCacheCodec,
): unknown =>
	codec === 'superjson'
		? decodeWithSuperjson(payload)
		: parseJson(payload);

const encodeWithSuperjson = (
	value: unknown,
): string => superjson.stringify(value);

const decodeWithSuperjson = (
	payload: string,
): unknown => superjson.parse(payload);

const parseJson = (
	payload: string,
): unknown => {
	try {
		return JSON.parse(payload) as unknown;
	} catch (error) {
		throw new Error(`The cache payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
};
