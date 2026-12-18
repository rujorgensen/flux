/**
 * The `rich` Live Cache codec: JSON that keeps Date, Map, Set, BigInt, RegExp, undefined and non-finite numbers.
 *
 * A value JSON cannot carry travels as a tagged object, `{ "$t": "<type>", "v": <data> }`. A plain object that has
 * its own `$t` key is wrapped as `{ "$t": "Object", "v": {...} }`, so a user value never reads as a tag.
 */

const TAG: string = '$t';

interface ITagged {
	$t: string;
	v?: unknown;
}

export const stringifyRich = (
	value: unknown,
): string => JSON.stringify(toTagged(value));

export const parseRich = (
	payload: string,
): unknown => {
	let parsed: unknown;

	try {
		parsed = JSON.parse(payload) as unknown;
	} catch (error) {
		throw new Error(`The cache payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}

	return fromTagged(parsed);
};

// ******************************************************************************
// *** Encoding
// ******************************************************************************

const toTagged = (
	value: unknown,
): unknown => {
	if (value === undefined) {
		return { $t: 'undefined' };
	}

	if (typeof value === 'bigint') {
		return { $t: 'BigInt', v: value.toString() };
	}

	if ((typeof value === 'number') && !Number.isFinite(value)) {
		return { $t: 'number', v: String(value) };
	}

	if ((typeof value !== 'object') || (value === null)) {
		return value;
	}

	if (value instanceof Date) {
		return { $t: 'Date', v: Number.isNaN(value.getTime()) ? null : value.toISOString() };
	}

	if (value instanceof RegExp) {
		return { $t: 'RegExp', v: [value.source, value.flags] };
	}

	if (value instanceof Map) {
		return { $t: 'Map', v: Array.from(value, ([k, v]: [unknown, unknown]): unknown[] => [toTagged(k), toTagged(v)]) };
	}

	if (value instanceof Set) {
		return { $t: 'Set', v: Array.from(value, toTagged) };
	}

	if (Array.isArray(value)) {
		return value.map(toTagged);
	}

	const object: Record<string, unknown> = Object.fromEntries(
		Object
			.entries(value)
			.map(([k, v]: [string, unknown]): [string, unknown] => [k, toTagged(v)]),
	);

	return Object.hasOwn(object, TAG) ? { $t: 'Object', v: object } : object;
};

// ******************************************************************************
// *** Decoding
// ******************************************************************************

const fromTagged = (
	value: unknown,
): unknown => {
	if ((typeof value !== 'object') || (value === null)) {
		return value;
	}

	if (Array.isArray(value)) {
		return value.map(fromTagged);
	}

	if (!Object.hasOwn(value, TAG)) {
		return fromObject(value as Record<string, unknown>);
	}

	const { $t, v }: ITagged = value as ITagged;

	switch ($t) {
		case 'undefined':
			return undefined;
		case 'BigInt':
			return BigInt(v as string);
		case 'number':
			return Number(v);
		case 'Date':
			return new Date((v as string | null) ?? Number.NaN);
		case 'RegExp':
			return new RegExp(...(v as [string, string]));
		case 'Map':
			return new Map((v as [unknown, unknown][]).map(([k, x]: [unknown, unknown]): [unknown, unknown] => [fromTagged(k), fromTagged(x)]));
		case 'Set':
			return new Set((v as unknown[]).map(fromTagged));
		case 'Object':
			return fromObject(v as Record<string, unknown>);
		default:
			throw new Error(`The cache payload has an unknown type tag '${String($t)}'`);
	}
};

const fromObject = (
	object: Record<string, unknown>,
): Record<string, unknown> =>
	Object.fromEntries(
		Object
			.entries(object)
			.map(([k, v]: [string, unknown]): [string, unknown] => [k, fromTagged(v)]),
	);
