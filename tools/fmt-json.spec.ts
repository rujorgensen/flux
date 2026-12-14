import { describe, expect, it } from 'bun:test';
import { openPairs } from './fmt-json.ts';

describe('openPairs', () => {
	it('breaks the line after a non-empty [ and {', () => {
		expect(openPairs('{"a": ["x", "y"], "b": {"c": 1}}')).toBe('{\n"a": [\n"x", "y"], "b": {\n"c": 1}}');
	});

	it('leaves empty pairs, pairs already open, and pairs followed by a comment', () => {
		const same: string[] = ['[]', '{ }', '[\n1]', '[ \r\n1]', '[ // c\n1]', '[ /* c */ 1]'];
		for (const source of same) {
			expect(openPairs(source)).toBe(source);
		}
	});

	it('breaks with the file\'s own line ending', () => {
		expect(openPairs('{"a": [1]}\r\n')).toBe('{\r\n"a": [\r\n1]}\r\n');
		expect(openPairs('[\r\n1]')).toBe('[\r\n1]');
	});

	it('skips brackets in strings and comments', () => {
		const same: string[] = ['"[a]"', '"\\"[a]"', '// [a]\n', '/* {a} */'];
		for (const source of same) {
			expect(openPairs(source)).toBe(source);
		}
	});
});
