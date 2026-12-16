import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { defineLiveCache } from './live-cache-contract';

describe('defineLiveCache', () => {
	it('builds a json contract for plain data and round trips a value', () => {
		const contract = defineLiveCache(
			'sensor' as const,
			Type.Object({ celsius: Type.Number() }),
		);

		expect(contract.codec).toBe('json');
		const encoded: string = contract.encode({ celsius: 21.4 });
		expect(encoded).toBe('{"celsius":21.4}');

		const decoded: unknown = contract.decode(encoded);
		expect(contract.check(decoded)).toBe(true);
	});

	it('refuses a Date schema with the json codec, at definition time', () => {
		expect(() =>
			defineLiveCache(
				'sensor' as const,
				Type.Object({ at: Type.Date() }),
			),
		).toThrowError('which plain JSON cannot carry: set codec: \'superjson\'');
	});

	it('carries Date and BigInt with the superjson codec: in the same type, out the same type', () => {
		const contract = defineLiveCache(
			'sensor' as const,
			Type.Object({ at: Type.Date(), id: Type.BigInt() }),
			{ codec: 'superjson' },
		);

		const value = { at: new Date(0), id: 10n };
		const decoded: unknown = contract.decode(contract.encode(value));

		expect(contract.check(decoded)).toBe(true);
		expect((decoded as { at: Date; }).at instanceof Date).toBe(true);
		expect((decoded as { id: bigint; }).id).toBe(10n);
	});

	it('throws loud when encode gets a value that fails the schema', () => {
		const contract = defineLiveCache(
			'sensor' as const,
			Type.Object({ celsius: Type.Number() }),
		);

		// @ts-expect-error -- a deliberately wrong shape
		expect(() => contract.encode({ celsius: 'warm' })).toThrowError('the value does not match the schema of the contract');
	});

	it('throws loud when the payload is not valid JSON', () => {
		const contract = defineLiveCache(
			'sensor' as const,
			Type.Object({ celsius: Type.Number() }),
		);

		expect(() => contract.decode('{not json')).toThrowError('not valid JSON');
	});

	it('refuses an Undefined schema root, whatever the codec', () => {
		expect(() =>
			defineLiveCache(
				'empty' as const,
				Type.Undefined(),
				{ codec: 'superjson' },
			),
		).toThrowError('undefined means the key is absent');
	});

	it('accepts undefined fields inside an object with superjson', () => {
		const contract = defineLiveCache(
			'sensor' as const,
			Type.Object({ note: Type.Optional(Type.String()) }),
			{ codec: 'superjson' },
		);

		expect(contract.codec).toBe('superjson');
	});
});
