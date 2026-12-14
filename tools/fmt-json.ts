#!/usr/bin/env bun
/*
 * A dprint wrapper for JSON and JSONC (config: the `json` section of dprint-ts.jsonc). dprint keeps an array or
 * object on one line when the author wrote it that way, with no option to always open it up. The pre-pass here
 * breaks the line after every non-empty `[` and `{`, and dprint then gives every element a line of its own:
 *
 *        // author wrote                 // raw dprint          // wrapper makes
 *        "dependsOn": ["a", "b"],        as written             "dependsOn": [
 *                                                                   "a",
 *                                                                   "b"
 *                                                               ],
 *
 * Empty pairs (`[]`, `{}`) stay as they are, and so does a pair whose first line ends in a comment.
 *
 * Usage:
 *   bun ./tools/fmt-json.ts <file>...            format files in place
 *   bun ./tools/fmt-json.ts                      format all JSON/JSONC files dprint doesn't exclude
 *   bun ./tools/fmt-json.ts --check [file]...    exit 1 if any file is not formatted; writes nothing
 *   bun ./tools/fmt-json.ts --stdin [name]       format stdin -> stdout ([name] defaults to stdin.json);
 *                                                used by the editor formatter integration
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
	type SpawnSyncReturns,
	spawnSync,
} from 'node:child_process';
import path from 'node:path';

const REPO_ROOT: string = path.resolve(import.meta.dir, '..');

// Not `node_modules/.bin/dprint`: on Windows that's a .cmd file, and spawnSync can't run those.
const DPRINT_LAUNCHER: string = `${REPO_ROOT}/node_modules/dprint/bin.cjs`;

const DPRINT_CONFIG: string = `${REPO_ROOT}/dprint-ts.jsonc`;

const JSON_GLOB: string = '**/*.{json,jsonc}';

const NEXT_ON_LINE: RegExp = /[ \t]*(\S|\r|\n)/y;

// What formatOne gives back: the formatted text, or what went wrong.
type TFormatResult = {
	ok: true;
	out: string;
} | {
	ok: false;
	detail: string;
};

/**
 * Runs dprint with `args`, from the repo root.
 *
 * @param { string[] } args
 * @param { string } input
 */
const runDprint = (
	args: string[],
	input?: string,
): SpawnSyncReturns<string> =>
	spawnSync(
		process.execPath,
		[DPRINT_LAUNCHER, ...args, '--config', DPRINT_CONFIG],
		{ cwd: REPO_ROOT, input, encoding: 'utf8', maxBuffer: 1e8 },
	);

/**
 * The pre-pass: a line break after every `[` and `{` that has something in it. Skips strings and comments. The
 * break matches the file's own (a Windows checkout has CRLF), so dprint keeps the file's line endings.
 *
 * @param { string } source
 */
export const openPairs = (
	source: string,
): string => {
	const newLine: string = source.includes('\r\n') ? '\r\n' : '\n';
	let out: string = '';
	let index: number = 0;
	while (index < source.length) {
		const char: string = source[index];
		// Strings, `//` comments and `/* */` comments are copied as they are.
		const end: number = (char === '"')
			? stringEnd(source, index)
			: (source.startsWith('//', index)
				? lineEnd(source, index)
				: (source.startsWith('/*', index)
					? blockCommentEnd(source, index)
					: index + 1));
		out += source.slice(index, end);
		if ((char === '[') || (char === '{')) {
			// What follows on the same line: the first element, the closer, a comment, or nothing (a line break).
			NEXT_ON_LINE.lastIndex = end;
			const next: string | undefined = NEXT_ON_LINE.exec(source)?.[1];
			if ((next !== undefined) && !['\n', '\r', '/', (char === '[') ? ']' : '}'].includes(next)) {
				out += newLine;
			}
		}
		index = end;
	}

	return out;
};

/**
 * The offset just past the string that starts at `start`.
 *
 * @param { string } source
 * @param { number } start
 */
const stringEnd = (
	source: string,
	start: number,
): number => {
	let index: number = start + 1;
	while ((index < source.length) && (source[index] !== '"')) {
		index += (source[index] === '\\') ? 2 : 1;
	}

	return index + 1;
};

/**
 * The offset of the line break that ends the `//` comment at `start` (or the end of the file).
 *
 * @param { string } source
 * @param { number } start
 */
const lineEnd = (
	source: string,
	start: number,
): number => {
	const end: number = source.indexOf('\n', start);

	return (end === -1) ? source.length : end;
};

/**
 * The offset just past the `/* *\/` comment at `start` (or the end of the file).
 *
 * @param { string } source
 * @param { number } start
 */
const blockCommentEnd = (
	source: string,
	start: number,
): number => {
	const end: number = source.indexOf('*/', start + 2);

	return (end === -1) ? source.length : end + 2;
};

/**
 * Formats one document through `dprint fmt --stdin`. `name` decides JSON or JSONC. It doesn't have to exist (an
 * unsaved editor buffer has no file).
 *
 * @param { string } source
 * @param { string } name
 */
const formatOne = (
	source: string,
	name: string,
): TFormatResult => {
	const relativeName: string = path.isAbsolute(name) ? path.relative(REPO_ROOT, name) : name;
	const dprint: SpawnSyncReturns<string> = runDprint(['fmt', '--stdin', relativeName], openPairs(source));
	if (dprint.error !== undefined) {
		return { ok: false, detail: dprint.error.message };
	}
	if (dprint.status !== 0) {
		return { ok: false, detail: dprint.stderr.trim() };
	}

	return { ok: true, out: dprint.stdout };
};

if (import.meta.main) {
	/*
	 * --stdin mode: formats what's in the editor, so unsaved changes get formatted too (used as the VS Code
	 * formatter). If anything fails, it exits with an error, so the editor keeps the original text.
	 */
	const stdinIndex: number = process.argv.indexOf('--stdin');
	if (stdinIndex !== -1) {
		const result: TFormatResult = formatOne(readFileSync(0, 'utf8'), process.argv[stdinIndex + 1] ?? 'stdin.json');
		if (!result.ok) {
			console.error(result.detail);
			process.exit(1);
		}
		process.stdout.write(result.out);
		process.exit(0);
	}

	const check: boolean = process.argv.includes('--check');

	const fileArguments: string[] = process.argv.slice(2).filter((argument: string) => argument !== '--check');

	// dprint lists the files, so its `excludes` and .gitignore apply, also to files given by name.
	const listing: SpawnSyncReturns<string> = runDprint(['output-file-paths', ...((fileArguments.length > 0) ? fileArguments.map((file: string) => path.resolve(file)) : [JSON_GLOB])]);
	if (listing.status !== 0) {
		console.error(listing.stderr.trim());
		process.exit(1);
	}
	const files: string[] = listing.stdout.split(/\r?\n/).filter((file: string) => /\.jsonc?$/.test(file));

	// Pass 1: the pre-pass. In --check mode, a file it would change is not formatted.
	let failed: boolean = false;
	for (const file of files) {
		const source: string = readFileSync(file, 'utf8');
		const opened: string = openPairs(source);
		if (opened === source) {
			continue;
		}
		if (check) {
			failed = true;
			console.error(`ERROR: ${path.relative(REPO_ROOT, file)}: not formatted (run \`bun run format:json\`).`);
		} else {
			writeFileSync(file, opened);
		}
	}

	// Pass 2: dprint itself. Given the glob rather than every file when formatting them all, and relative paths
	// otherwise, so the command line stays short (Windows caps it at 32k characters).
	if (files.length > 0) {
		const dprint: SpawnSyncReturns<string> = runDprint([check ? 'check' : 'fmt', ...((fileArguments.length > 0) ? files.map((file: string) => path.relative(REPO_ROOT, file)) : [JSON_GLOB])]);
		process.stdout.write(dprint.stdout);
		process.stderr.write(dprint.stderr);
		failed ||= dprint.status !== 0;
	}

	process.exit(failed ? 1 : 0);
}
