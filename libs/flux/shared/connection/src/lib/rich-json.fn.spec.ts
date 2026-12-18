import { describe, expect, it } from 'bun:test';
import { parseRich, stringifyRich } from './rich-json.fn';

const roundTrip = (
	value: unknown,
): unknown => parseRich(stringifyRich(value));

describe('rich JSON', () => {
	it('keeps every supported type, nested', () => {
		const value: unknown = {
			at: new Date('2026-12-18T10:00:00.000Z'),
			id: 12345678901234567890n,
			pattern: /a+b/gi,
			byId: new Map<unknown, unknown>([[1n, { seen: new Set([new Date(0)]) }]]),
			tags: new Set(['a', 'b']),
			note: undefined,
			list: [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, 'x', 1.5, true],
		};

		expect(roundTrip(value)).toEqual(value);
	});

	it('keeps an undefined field as an own key', () => {
		expect(Object.hasOwn(roundTrip({ note: undefined }) as object, 'note')).toBe(true);
	});

	it('keeps an invalid Date invalid', () => {
		expect(Number.isNaN((roundTrip(new Date('nope')) as Date).getTime())).toBe(true);
	});

	it('does not read a user object with a $t key as a tag', () => {
		const value: unknown = { $t: 'Date', v: 'not a date', inner: { $t: 'undefined' } };

		expect(roundTrip(value)).toEqual(value);
	});

	it('writes plain data as plain JSON', () => {
		expect(stringifyRich({ a: [1, 'b', null] })).toBe('{"a":[1,"b",null]}');
	});

	it('throws loud on an unknown tag and on bad JSON', () => {
		expect(() => parseRich('{"$t":"Nope"}')).toThrowError('unknown type tag \'Nope\'');
		expect(() => parseRich('{not json')).toThrowError('not valid JSON');
	});
});
