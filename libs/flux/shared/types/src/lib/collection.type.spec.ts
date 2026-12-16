import { describe, expect, it } from 'bun:test';
import {
	type TSnapshotElement,
	hashElements,
	parseElementOp,
	validateCollectionNameOrThrow,
} from './collection.type';

const el = (
	id: string,
	pos: string,
	payload: string,
): TSnapshotElement => [id, pos, payload] as TSnapshotElement;

describe('collection types', () => {
	it('hashes a snapshot the same in any order, and differently when an element changes', () => {
		const one: string = hashElements([el('a', 'V', '1'), el('b', 'k', '"x"')]);

		expect(one).toMatch(/^[0-9a-f]{8}$/);
		expect(hashElements([el('b', 'k', '"x"'), el('a', 'V', '1')])).toBe(one);
		expect(hashElements([el('a', 'V', '2'), el('b', 'k', '"x"')])).not.toBe(one);
		expect(hashElements([el('a', 'W', '1'), el('b', 'k', '"x"')])).not.toBe(one);
		expect(hashElements([])).toBe('00000000');
	});

	it('parses an op envelope and keeps colons in the payload', () => {
		expect(parseElementOp('i:a1:V:{"t":"x:y"}')).toEqual({ code: 'i', id: 'a1', pos: 'V', payload: '{"t":"x:y"}' });
		expect(parseElementOp('d:a1::')).toEqual({ code: 'd', id: 'a1', pos: '', payload: '' });
	});

	it('refuses an invalid op envelope', () => {
		expect(parseElementOp('x:a:V:1')).toBeUndefined();
		expect(parseElementOp('i:#seq:V:1')).toBeUndefined();
		expect(parseElementOp('i:a:V-1:1')).toBeUndefined();
		expect(parseElementOp('i:a')).toBeUndefined();
	});

	it('validates a collection name like a Cache Key', () => {
		expect(validateCollectionNameOrThrow('todo-list-1')).toBe(true);
		expect(() => validateCollectionNameOrThrow('a:b')).toThrow();
		expect(() => validateCollectionNameOrThrow('')).toThrow();
	});
});
