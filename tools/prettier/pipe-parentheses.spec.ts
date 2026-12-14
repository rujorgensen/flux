import { describe, expect, it } from 'bun:test';
import { format } from 'prettier';
import { pipeParentheses } from './pipe-parentheses.ts';

const prettierFormat = (html: string): Promise<string> => format(html, { filepath: 'x.component.html', plugins: [pipeParentheses], parser: 'angular', printWidth: 350, singleQuote: true });

const same = async (html: string): Promise<void> => expect(await prettierFormat(`<p [t]="${html}"></p>`)).toBe(`<p [t]="${html}"></p>\n`);
const becomes = async (from: string, to: string): Promise<void> => expect(await prettierFormat(`<p [t]="${from}"></p>`)).toBe(`<p [t]="${to}"></p>\n`);

describe('pipe-parentheses', () => {
	it('keeps the parentheses as is', async () => {
		await same(`!link.sublinks || (link.sublinks.length === 0)`);
		await same(`(a | t) + 1`);
		await same(`x ? (a | t) : (b | t)`);
		await same(`!(a || b)`);
		await same(`(a | t)?.x`);
		await same(`(a ? b : c) | translate`);
	});

	it('parenthesizes a compound pipe input, leaves single terms without', async () => {
		await becomes(`a.b + 'Grp' | translate | sprintf: n`, `(a.b + 'Grp') | translate | sprintf: n`);
		await becomes(`(user.name) | translate`, `(user.name) | translate`);
		await same(`user.name | translate | capitalizeFirst`);
		await same(`fn(a) | async`);
	});

	it('still normalises spacing and quotes', async () => {
		await becomes(`a==='x'||(b)`, `a === 'x' || (b)`);
		await becomes(`a | t:'x'`, `a | t: 'x'`);
		await becomes(`a|t:x:y`, `a | t: x : y`);
	});

	it('does not double parentheses on a shared subtree (assignment in an action)', async () => {
		expect(await prettierFormat(`<p (c)="x = (a) ? c : d"></p>`)).toBe(`<p (c)="x = (a) ? c : d"></p>\n`);
		expect(await prettierFormat(`<p (c)="s = (s === E.A) ? E.B : E.C"></p>`)).toBe(`<p (c)="s = (s === E.A) ? E.B : E.C"></p>\n`);
		expect(await prettierFormat(`<p (c)="x = (a | t)"></p>`)).toBe(`<p (c)="x = (a | t)"></p>\n`);
	});

	it('leaves root-level parentheses to prettier', async () => {
		expect(await prettierFormat(`<p (c)="(null)"></p>`)).toBe(`<p (c)="(null)"></p>\n`);
		expect(await prettierFormat(`<p (c)="(a) + 1; (b)"></p>`)).toBe(`<p (c)="((a) + 1); (b)"></p>\n`);
		await becomes(`(a === 1)`, `a === 1`);
	});

	it('keeps a multi-line ternary multi-line, collapses nothing else', async () => {
		const expr = (source: string): Promise<string> => format(source, { parser: '__ng_interpolation', printWidth: 350, tabWidth: 4, singleQuote: true, experimentalOperatorPosition: 'start', plugins: [pipeParentheses] });
		const multi: string = `a !== undefined\n    ? (b | t: a)\n    : ('x' | translate)`;
		expect(await expr(`a !== undefined\n? (b | t: a)\n: ('x' | translate)`)).toBe(multi);
		expect(await expr(multi)).toBe(multi);
		expect(await expr(`a ? b : c`)).toBe(`a ? b : c`);
		expect(await expr(`(a?.length || 0)\n+ '/' + LEN`)).toBe(`(a?.length || 0)\n    + '/'\n    + LEN`);
		expect(await expr(`(a * b) *\n(1 - c) | number: '1.1-1'`)).toBe(`((a * b)\n    * (1 - c)) | number: '1.1-1'`);
		expect(await expr(`a + b`)).toBe(`a + b`);
	});

	it('leaves its own output unchanged when run again (idempotent)', async () => {
		const once: string = await prettierFormat(`<p>{{ a + b | t }} {{ ((a)) }}</p>`);
		expect(await prettierFormat(once)).toBe(once);
		expect(once).toBe(`<p>{{ (a + b) | t }} {{ a }}</p>\n`);
	});
});
