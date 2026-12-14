#!/usr/bin/env bun
/*
 * A dprint wrapper that keeps line breaks and other layout choices dprint has no option for. It runs a pre-pass
 * (tools/fmt-ts/mark.ts), then dprint, then a post-pass (tools/fmt-ts/post.ts). Each rule below shows what the
 * author wrote, what raw dprint makes of it, and what the wrapper keeps.
 *
 * 1. Empty pairs split over several lines: parameter lists, calls without arguments, empty arrays and objects,
 *    and empty class bodies. dprint always collapses them, since there's nothing inside for it to keep the line
 *    break on. This only keeps a break the author wrote, with one exception: a class member's collapsed `()` is
 *    opened up, since the split form is the convention there (methods, constructors, accessors, field arrows):
 *
 *        // author wrote                 // raw dprint          // wrapper keeps
 *        const auth = async (            async (): P => {       as written
 *        ): Promise<string> => {
 *
 *        protected getScreenSize(        getScreenSize(): void  as written
 *        ): void {
 *
 *        protected getScreenSize(): void      —              opened up to
 *                                                           the split form
 *
 *        this.init(                      this.init();           as written
 *        );
 *
 *        patterns: [                     patterns: [],          as written
 *        ],
 *
 * 2. A `;` on its own line. dprint pulls it up onto the statement, whatever the statement ends with (a call, a
 *    property, a literal, ...):
 *
 *        db.query('...')                 db.query('...')        as written
 *            .get()                          .get();
 *            ;
 *
 * 3. An arrow body on its own line. dprint pulls it up when it fits on the line:
 *
 *        .catch((error) =>               .catch((error) => console.error(error));
 *            console.error(error),                              as written
 *        );
 *
 *    Where dprint leaves such a body on the indent of the `=>` line (a body in parentheses or an array literal, or
 *    one after a multi-line signature), the post-pass indents it one level. A block body's `{` isn't kept on its
 *    own line, it goes on the `=>` line.
 *
 * 4. A parameter decorator on its own line. dprint always pulls it onto the parameter:
 *
 *        @Inject(DOCUMENT)               @Inject(DOCUMENT) private readonly _document: Document,
 *        private readonly _document: Document,                  as written
 *
 * 5. A blank line at the top and at the bottom of a class body. dprint always removes them. *Enforced* on every
 *    class with members:
 *
 *        class Foo {                     class Foo {            class Foo {
 *                                            private a = 1;
 *            private a = 1;              }                          private a = 1;
 *
 *        }                                                      }
 *
 * 6. A blank line between parameters. dprint always removes it. Kept when the author wrote one, and *enforced*
 *    before a decorated parameter (other than the first) in a multi-line parameter list:
 *
 *        createPolarisC$(                createPolarisC$(       as written, and
 *            @CurrentUser()                  @CurrentUser()     added when
 *            user: IUser_S,                  user: IUser_S,     missing before
 *                                            @Body()            `@Body()`
 *            @Body()                         body: ICreateDTO,
 *            body: ICreateDTO,
 *
 * 7. Single-line type literals stay on their line and keep (or get) their trailing `;`, which dprint always
 *    drops, with no option to keep it (`typeLiteral.trailingCommas` only works for commas):
 *
 *        (): { status: 'ok' } => {}     (): { status: 'ok' } => {}    (): { status: 'ok'; } => {}
 *
 *        (a: { x: 1; y: 2 }) => {}      (a: { x: 1; y: 2 }) => {}     (a: { x: 1; y: 2; }) => {}
 *
 * 8. A trailing comma on a call whose `)` is on a later line than its last argument. dprint's `onlyMultiLine`
 *    only sees an argument list as multi-line when the *first* argument starts on a new line, so a hanging arrow
 *    argument loses its comma:
 *
 *        switchMap((x) =>                switchMap((x) =>             as written,
 *            x.pipe(toArray()),              x.pipe(toArray())        and added when
 *        ),                              ),                           missing
 *
 * 9. Column-aligned trailing comments. dprint always shrinks the gap before a trailing `//` to one space. A
 *    comment with two or more spaces before its `//` keeps its column (or gets one space, if the code no longer
 *    fits in front of it; a tab counts up to the next multiple of 4). Comments with one space are left to dprint:
 *
 *        a: number;        // a           a: number; // a         as written
 *        bbbb: string;     // b           bbbb: string; // b
 *
 * 10. Parentheses around a comparison next to `&&` or `||`. dprint has no option for it, so the pre-pass adds
 *     them and dprint keeps them:
 *
 *        a < b || c === d                a < b || c === d       (a < b) || (c === d)
 *
 * 11. No parentheses around a ternary's condition when they hold just one simple operand (an identifier, a
 *     property or element access, a call, `!x`, `this`). Anything with an operator inside is left alone:
 *
 *        (x.date) ? a : b                (x.date) ? a : b       x.date ? a : b
 *        (a || b) ? a : b                (a || b) ? a : b       as written
 *
 * 12. A blank line before a comment. dprint keeps a blank line between statements, but drops it before a comment
 *     in an argument list, in a member chain and at the start of a block. So the same blank line would survive
 *     in one place and not in another. Kept everywhere:
 *
 *        .use(cookieParser())            .use(cookieParser())    as written
 *                                            // Guard all routes
 *        // Guard all routes             .useGlobalGuards(g)
 *        .useGlobalGuards(g)
 *
 * 13. Parentheses around a nested ternary (what `unicorn/no-nested-ternary` asks for). dprint has no option for
 *     it, so the pre-pass adds them, and dprint then indents the inner ternary one level deeper:
 *
 *        a                               a                      a
 *            ? b                             ? b                    ? b
 *            : c                             : c                    : (c
 *            ? d                             ? d                        ? d
 *            : e                             : e                        : e);
 *
 * 14. A multi-line array always opens up: `[` ends its line, every element gets a line of its own, and `]` gets
 *     its own line too. dprint would keep the first element hugging the `[` (and the last hugging the `]`):
 *
 *        buttons: [{                     buttons: [{            buttons: [
 *            a: 1,                           a: 1,                  {
 *        }, {                            }, {                           a: 1,
 *            b: 2,                           b: 2,                  },
 *        }],                             }],                        {
 *                                                                       b: 2,
 *                                                                   },
 *                                                               ],
 *
 * 15. No leading `|` / `&` before the first member of a multi-line union or intersection type. dprint always
 *     adds one, with no option not to, so the post-pass removes it:
 *
 *        type T =                        type T =               type T =
 *            A                               | A                    A
 *            | B;                            | B;                   | B;
 *
 * 16. A union / intersection member with a comment in front of it keeps its `|` / `&` on the member's line.
 *     dprint moves the operator to the start of the line but leaves the comment where it was, so the operator
 *     ends up alone on a line. The pre-pass moves the operator past the comment:
 *
 *        'a' |                           'a'                    'a'
 *        /** b *\/                        |                      /** b *\/
 *        'b'                             /** b *\/               | 'b'
 *                                        'b'
 *
 * 17. A blank line before a decorated class member (other than the first), above any comment in front of it.
 *     *Enforced*. dprint keeps it once it's there:
 *
 *        public a = 1;                   public a = 1;          public a = 1;
 *        @Input()                        @Input()
 *        public b = 2;                   public b = 2;          @Input()
 *                                                               public b = 2;
 *
 * 18. Parentheses around an arrow body whose `(` ends its line. dprint drops them around an array literal and
 *     pulls the `[` up onto the `=>` line:
 *
 *        (a) => (                        (a) => [               as written
 *            [                               1,
 *                1,                      ]
 *            ]
 *        )
 *
 * 19. One argument per line, when the author broke the line between two arguments (a break inside an argument,
 *     like a callback body, doesn't count). dprint only keeps an argument list multi-line when the first argument
 *     starts on a new line, and otherwise pulls every argument up. The pre-pass adds a newline after the `(`,
 *     which dprint then spreads over every argument:
 *
 *        log(`a`,                        log(`a`, T.ERR, true)  log(
 *            T.ERR,                                                 `a`,
 *            true)                                                  T.ERR,
 *                                                                   true,
 *                                                               )
 *
 * 20. Data arrays, with more than 30 elements (mock bytes, fixtures), keep the rows the author wrote. Rule 14
 *     still opens them after the `[`, dprint gives every element its own line, and the post-pass joins back the
 *     ones that shared a line (never across a comment):
 *
 *        const d = [                     const d = [            as written
 *            0x24, 0x18, ... 0x98,           0x24,
 *            0x01, 0x02, ... 0x10,           0x18,
 *        ];                                  ...
 *
 * 21. Hugged `<...>` lists (type arguments and type parameters). dprint gives every item of a multi-line list
 *     its own line, `<` and `>` included. A first item the author wrote on the `<` line stays there, and so does
 *     a `>` written right after the last item. A single item hugging both moves back the indent level the
 *     brackets no longer add:
 *
 *        z.ZodArray<z.ZodObject<{        z.ZodArray<            as written
 *            a: string;                      z.ZodObject<{
 *        }>>                                     a: string;
 *                                            }>
 *                                        >
 *
 * 22. No stacked closers. A call's `)` kept on its own line (the pre-pass half of rule 8) moves up next to the
 *     last argument when dprint starts that argument's last line with a closer on the same indent. Without this
 *     rule, the wrapper would put `),` and `);` in the same column:
 *
 *        f((x) => (                      f((x) => (             f((x) => (
 *            x.a)),                          x.a                    x.a
 *        );                              ));                    ));
 *
 * 23. A comment between a ternary's `?` / `:` and its branch. dprint makes it trail the operator, then moves it
 *     in front of the operator on the next run, so the output would never settle. The pre-pass moves the
 *     operator past the comment:
 *
 *        c ?                             c                      c
 *            // x                            ? // x                 // x
 *            a                               a                      ? a
 *
 * Usage:
 *   bun ./tools/fmt-ts.ts <file>...            format files in place
 *   bun ./tools/fmt-ts.ts                      format all tracked TS and JS files
 *   bun ./tools/fmt-ts.ts --check [file]...    exit 1 if any file is not formatted; writes nothing
 *   bun ./tools/fmt-ts.ts --stdin [name]       format stdin -> stdout ([name] defaults to stdin.ts);
 *                                              used by the editor formatter integration
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
	type SpawnSyncReturns,
	execFileSync,
	spawnSync,
} from 'node:child_process';
import path from 'node:path';
import { isTypeScriptFileName, type TTypeScriptFileName } from './fmt-ts/common';
import { markText } from './fmt-ts/mark';
import { authorLayout, type IAuthorLayout, postProcess } from './fmt-ts/post';

const REPO_ROOT: string = path.resolve(import.meta.dir, '..');

// Not `node_modules/.bin/dprint`: on Windows that's a .cmd file, and spawnSync can't run those.
const DPRINT_LAUNCHER: string = `${REPO_ROOT}/node_modules/dprint/bin.cjs`;

const DPRINT_CONFIG: string = `${REPO_ROOT}/dprint-ts.jsonc`;

const IGNORE_FOLDERS: RegExp = /(^|\/)(node_modules|dist|\.nx|\.angular|@prisma-types|backup|coverage|tmp|assets)\//;

// What formatOne gives back: the formatted text, or what went wrong.
type TFormatResult = {
	ok: true;
	out: string;
} | {
	ok: false;
	detail: string;
};

/**
 * Windows checkouts have CRLF; dprint emits LF. The passes work on LF, and line endings are left to git.
 *
 * @param { string } text
 */
const toLf = (
	text: string,
): string => text.replace(/\r\n/g, '\n');

/**
 * Reads a file, with LF line endings. Gives undefined if the file disappeared between listing and reading it.
 *
 * @param { string } file
 */
const readIfExists = (
	file: string,
): string | undefined => {
	try {
		return toLf(readFileSync(file, 'utf8'));
	} catch {
		return undefined;
	}
};

/**
 * Formats one document through `dprint fmt --stdin`. `name` decides the language. It's relative to the repo
 * root and doesn't have to exist (an unsaved editor buffer has no file).
 *
 * @param { string } source
 * @param { TTypeScriptFileName } name
 */
const formatOne = (
	source: string,
	name: TTypeScriptFileName,
): TFormatResult => {
	const relativeName: string = path.isAbsolute(name) ? path.relative(REPO_ROOT, name) : name;
	const dprint: SpawnSyncReturns<string> = spawnSync(
		process.execPath,
		[DPRINT_LAUNCHER, 'fmt', '--stdin', relativeName, '--config', DPRINT_CONFIG],
		{ input: markText(name, source), encoding: 'utf8', maxBuffer: 1e8 },
	);
	if (dprint.error !== undefined) {
		return { ok: false, detail: dprint.error.message };
	}
	if (dprint.status !== 0) {
		return { ok: false, detail: dprint.stderr.trim() };
	}

	return { ok: true, out: postProcess(name, dprint.stdout, authorLayout(name, source)) };
};

/*
 * --stdin mode: formats what's in the editor, so unsaved changes get formatted too (used as the VS Code
 * formatter). If anything fails, it exits with an error without writing anything, so the editor keeps the
 * original text.
 */
const stdinIndex: number = process.argv.indexOf('--stdin');

if (stdinIndex !== -1) {
	const name: string = process.argv[stdinIndex + 1] ?? 'stdin.ts';
	if (!isTypeScriptFileName(name)) {
		console.error(`ERROR: ${name}: not a TypeScript or JavaScript file name.`);
		process.exit(1);
	}
	const result: TFormatResult = formatOne(toLf(readFileSync(0, 'utf8')), name);
	if (!result.ok) {
		console.error(result.detail);
		process.exit(1);
	}
	process.stdout.write(result.out);
	process.exit(0);
}

const check: boolean = process.argv.includes('--check');

const fileArguments: string[] = process.argv.slice(2).filter((argument: string) => argument !== '--check');

// The files given, or every tracked TS and JS file when none are.
const candidates: string[] = (fileArguments.length > 0)
	? fileArguments
	// No shell: cmd.exe on Windows would pass the quotes in '*.ts' on to git.
	: execFileSync('git', ['ls-files', '*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.mjs'], { encoding: 'utf8', maxBuffer: 1e8 })
		.trim()
		.split('\n');

const files: TTypeScriptFileName[] = candidates.filter((file: string): file is TTypeScriptFileName =>
	isTypeScriptFileName(file) && !IGNORE_FOLDERS.test(file),
);

if (files.length === 0) {
	process.exit(0);
}

if (check) {
	let failed: boolean = false;
	for (const file of files) {
		const source: string = toLf(readFileSync(file, 'utf8'));
		const result: TFormatResult = formatOne(source, file);
		if (!result.ok) {
			failed = true;
			console.error(`ERROR: ${file}: ${result.detail}`);
		} else if (result.out !== source) {
			failed = true;
			console.error(`ERROR: ${file}: not formatted (run \`bun run format:ts\`).`);
		}
	}
	process.exit(failed ? 1 : 0);
}

// Pass 1: mark the places to keep, and record the layout dprint loses (rules 20 and 21) for pass 2.
const layoutByFile: Map<TTypeScriptFileName, IAuthorLayout> = new Map();
for (const file of files) {
	const source: string | undefined = readIfExists(file);
	if (source === undefined) {
		continue;
	}
	layoutByFile.set(file, authorLayout(file, source));
	const marked: string = markText(file, source);
	if (marked !== source) {
		writeFileSync(file, marked);
	}
}

// In batches, so the command line stays short: Windows caps it at 32k characters, and all tracked TS files take
// several times that.
let dprintStatus: number = 0;
for (let start: number = 0; start < files.length; start += 200) {
	const dprintRun: SpawnSyncReturns<Buffer> = spawnSync(
		process.execPath,
		[DPRINT_LAUNCHER, 'fmt', '--allow-no-files', '--config', DPRINT_CONFIG, ...files.slice(start, start + 200)],
		{ stdio: 'inherit' },
	);
	dprintStatus ||= dprintRun.status ?? 1;
}

/*
 * Pass 2: always runs, even when dprint failed, so no markers are ever left behind in the files.
 */
for (const file of files) {
	const source: string | undefined = readIfExists(file);
	if (source === undefined) {
		continue;
	}
	const out: string = postProcess(file, source, layoutByFile.get(file) ?? authorLayout(file, source));
	if (out !== source) {
		writeFileSync(file, out);
	}
}

process.exit(dprintStatus);
