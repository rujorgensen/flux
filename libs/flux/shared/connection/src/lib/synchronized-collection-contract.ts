/**
 * The contract of a Synchronized List or Object (ADR-0008): the collection name,
 * the TypeBox schema of one element, and the codec, in one object, like a Live
 * Cache contract. Both ends derive their types from it.
 *
 * The hash check compares the local copy with the Mesh's snapshot every
 * `hashCheckMs` or every `hashCheckOps` applied ops, whichever comes first.
 */

import type { Static, TSchema } from '@sinclair/typebox';
import { type TCacheKeyName, type TCollectionName, validateCollectionNameOrThrow } from '@flux/shared/types';
import { type ILiveCacheContract, type ILiveCacheOptions, defineLiveCache } from './live-cache-contract';

export type TCollectionKind = 'list' | 'object';

export interface ISynchronizedCollectionOptions extends ILiveCacheOptions {
	/** Default 60 000 ms. */
	hashCheckMs?: number;
	/** Default 100 ops. */
	hashCheckOps?: number;
}

export interface ISynchronizedCollectionContract<TKind extends TCollectionKind, TElement> extends Omit<ILiveCacheContract<TCacheKeyName, TElement>, 'key'> {
	readonly kind: TKind;
	readonly name: TCollectionName;
	readonly hashCheckMs: number;
	readonly hashCheckOps: number;
}

const define = <TKind extends TCollectionKind, TSchemaType extends TSchema>(
	kind: TKind,
	name: string,
	schema: TSchemaType,
	options: ISynchronizedCollectionOptions | undefined,
): ISynchronizedCollectionContract<TKind, Static<TSchemaType>> => {
	// A bad name fails here, at definition time, not as a far-away refusal.
	validateCollectionNameOrThrow(name);

	const { key: _key, ...element } = defineLiveCache(name as TCacheKeyName, schema, options);

	return {
		...element,
		encode: (value: Static<TSchemaType>): string => {
			if (!element.check(value)) {
				throw new Error(`Collection '${name}': the element does not match the schema of the contract`);
			}

			return element.encode(value);
		},
		kind,
		name: name as TCollectionName,
		hashCheckMs: options?.hashCheckMs ?? 60_000,
		hashCheckOps: options?.hashCheckOps ?? 100,
	};
};

/** A Synchronized List: an ordered list of elements of one schema. */
export const defineSynchronizedList = <TSchemaType extends TSchema>(
	name: string,
	elementSchema: TSchemaType,
	options?: ISynchronizedCollectionOptions,
): ISynchronizedCollectionContract<'list', Static<TSchemaType>> => define('list', name, elementSchema, options);

/** A Synchronized Object: named properties whose values share one schema. */
export const defineSynchronizedObject = <TSchemaType extends TSchema>(
	name: string,
	valueSchema: TSchemaType,
	options?: ISynchronizedCollectionOptions,
): ISynchronizedCollectionContract<'object', Static<TSchemaType>> => define('object', name, valueSchema, options);
