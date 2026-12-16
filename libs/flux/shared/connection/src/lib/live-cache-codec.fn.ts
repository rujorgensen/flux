/**
 * The Live Cache codec helpers: the compiled TypeBox check and the guard that
 * refuses a schema the codec cannot carry (ADR-0007).
 *
 * `json` loses Date, Map, Set, BigInt, RegExp and undefined on the wire, so a
 * contract with those types and the `json` codec would hand every subscriber
 * silently wrong values. It refuses to build instead, at definition time.
 */

import { type TSchema } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { TLiveCacheCodec } from './live-cache-contract';

const KIND: unique symbol = Symbol.for('TypeBox.Kind') as typeof KIND;

// Type kinds plain JSON cannot carry without loss. `Undefined` is exotic
// everywhere: the stream uses `undefined` for an absent key (ADR-0007).
const JSON_BLIND_KINDS: ReadonlySet<string> = new Set([
	'Date',
	'BigInt',
	'RegExp',
	'Undefined',
	'Symbol',
	'Function',
	'Promise',
	'Uint8Array',
]);

/** Compiles the schema to one check function, once per contract. */
export const compileCheck = (
	schema: TSchema,
	codec: TLiveCacheCodec,
): (value: unknown) => boolean => {
	if (codec === 'json') {
		const exotic: string | undefined = findKind(schema, JSON_BLIND_KINDS);

		if (exotic !== undefined) {
			throw new Error(`The schema uses Type.${exotic}(), which plain JSON cannot carry: set codec: 'superjson'`);
		}
	}

	// The root itself may never be undefined: undefined means "key absent".
	if ((schema as unknown as Record<PropertyKey, unknown>)[KIND] === 'Undefined') {
		throw new Error('The schema root cannot be Undefined: undefined means the key is absent');
	}

	const check = TypeCompiler.Compile(schema);

	return (value: unknown): boolean => check.Check(value);
};

/** Finds the first matching kind anywhere in the schema, or undefined. */
const findKind = (
	schema: unknown,
	kinds: ReadonlySet<string>,
	seen: Set<unknown> = new Set(),
): string | undefined => {
	if ((typeof schema !== 'object') || (schema === null) || seen.has(schema)) {
		return undefined;
	}

	seen.add(schema);

	const kind: unknown = (schema as Record<PropertyKey, unknown>)[KIND];

	if ((typeof kind === 'string') && kinds.has(kind)) {
		return kind;
	}

	const record: Record<string, unknown> = schema as Record<string, unknown>;

	for (const key of ['properties', 'patternProperties', 'items', 'additionalProperties', 'anyOf', 'allOf', 'oneOf', 'not']) {
		const child: unknown = record[key];

		if (child === undefined) {
			continue;
		}

		// `properties` and `patternProperties` are maps of schemas, not schemas.
		if ((key === 'properties') || (key === 'patternProperties')) {
			for (const entry of Object.values(child as Record<string, unknown>)) {
				const found: string | undefined = findKind(entry, kinds, seen);

				if (found !== undefined) {
					return found;
				}
			}

			continue;
		}

		if (Array.isArray(child)) {
			for (const entry of child) {
				const found: string | undefined = findKind(entry, kinds, seen);

				if (found !== undefined) {
					return found;
				}
			}
		} else {
			const found: string | undefined = findKind(child, kinds, seen);

			if (found !== undefined) {
				return found;
			}
		}
	}

	return undefined;
};
