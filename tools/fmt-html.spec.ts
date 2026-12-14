import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const runFormatter = (
	contents: string,
	flag?: string,
): { readonly after: string; readonly stderr: string; readonly status: number | null; } => {
	// Inside the repo: fmt-html passes files outside it through untouched (dprint resolves them against the root).
	const dir: string = mkdtempSync(join(import.meta.dir, '.fmt-html-spec-'));
	const file: string = join(dir, 'x.component.html');

	writeFileSync(file, contents);

	const result = spawnSync('bun', [join(import.meta.dir, 'fmt-html.ts'), ...(flag ? [flag] : []), file], { encoding: 'utf8' });

	const after: string = readFileSync(file, 'utf8');

	rmSync(dir, { recursive: true });

	return { after, stderr: result.stderr, status: result.status };
};

describe('fmt-html', () => {
	// `'\'s'` inside a double-quoted attribute: markup_fmt rejects it (PRIVA-183).
	const REJECTED = `<tm-layout [header]="(dog.name + '\\'s') + ' Profile'"></tm-layout>\n`;

	it('leaves a template markup_fmt rejects untouched and fails', () => {
		const { after, stderr, status } = runFormatter(REJECTED);

		expect(after).toBe(REJECTED);
		expect(stderr).toContain('File left unformatted');
		expect(status).toBe(1);
	});

	it('skips a file that opts out', () => {
		const source: string = `<!-- fmt-html-ignore: test -->\n${REJECTED}`;
		const { after, status } = runFormatter(source);

		expect(after).toBe(source);
		expect(status).toBe(0);
	});

	it('formats markup, expressions and comment bodies with tabs', () => {
		const { after, status } = runFormatter(
			`<div    class="a"   >\n    <!--\n        note\n    -->\n    {{ x | date:'short' }}\n</div>\n`,
		);

		expect(after).toBe(`<div class="a">\n\t<!--\n\t\tnote\n\t-->\n\t{{ x | date: 'short' }}\n</div>\n`);
		expect(status).toBe(0);
	});

	it('--check reports an unformatted file without writing it', () => {
		const source: string = `<div    class="a"   ></div>\n`;
		const { after, stderr, status } = runFormatter(source, '--check');

		expect(after).toBe(source);
		expect(stderr).toContain('not formatted');
		expect(status).toBe(1);
	});
});
