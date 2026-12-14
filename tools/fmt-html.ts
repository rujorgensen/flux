#!/usr/bin/env bun
/*
 * Formats the repo's HTML/Angular templates in two passes:
 *
 *  1.  Markup: dprint + markup_fmt (see dprint-html.jsonc) formats tags, attributes, control-flow blocks
 *      and whitespace. It does not touch the text inside expressions.
 *
 *  2.  Expressions: every binding, event handler, interpolation and control-flow is found with
 *      Angular's own template parser (@angular/compiler gives exact source positions) and formatted
 *      with prettier's Angular expression parsers plus tools/prettier/pipe-parentheses.ts, which keeps
 *      the parentheses as written and adds them around pipe inputs.
 *
 * If markup_fmt cannot parse a file (a real template error, e.g. a stray `;` in `@if (x;)`, an unclosed
 * tag etc.) or its output keeps changing, the file is left as is, an error is printed and the run exits 1.
 * Fix the template.
 *
 * For valid Angular that markup_fmt does not support yet (grouped `@case (a) @case (b) { }`),
 * put `<!-- fmt-html-ignore: <reason> -->` at the top of the file and it is skipped.
 *
 * markup_fmt only treats `*.component.html` as Angular, so `*.page.html` and `*.layout.html` are passed
 * to it under a made-up `*.component.html` name (we should probably add linter rules for html file names).
 *
 * Usage:
 *   bun ./tools/fmt-html.ts <file>...              format files in place
 *   bun ./tools/fmt-html.ts                        format all tracked *.html files
 *   bun ./tools/fmt-html.ts --check [file]...      exit 1 if any file is not formatted or cannot be; writes nothing (used by pre-push)
 *   bun ./tools/fmt-html.ts --stdin [name]         format stdin to stdout ([name] defaults to stdin.component.html); used by the editor integration
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
	type SpawnSyncReturns,
	execSync,
	spawnSync,
} from 'node:child_process';
import path from 'node:path';
import {
	type ParsedTemplate,
	type TmplAstNode,
	ASTWithSource,
	Interpolation,
	parseTemplate,
	TmplAstBoundText,
	TmplAstDeferredBlock,
	TmplAstElement,
	TmplAstForLoopBlock,
	TmplAstIfBlock,
	TmplAstLetDeclaration,
	TmplAstSwitchBlock,
	TmplAstBoundAttribute,
	TmplAstTemplate,
} from '@angular/compiler';
import * as prettier from 'prettier';
import { pipeParentheses } from './prettier/pipe-parentheses.ts';

const REPO_ROOT: string = path.resolve(import.meta.dir, '..');

// Not `node_modules/.bin/dprint`: on Windows that's a .cmd file, and spawnSync can't run those.
const DPRINT_LAUNCHER: string = `${REPO_ROOT}/node_modules/dprint/bin.cjs`;

const DPRINT_CONFIG: string = `${REPO_ROOT}/dprint-html.jsonc`;

// Same indent/width as dprint-html.jsonc. Prettier only ever sees one expression at a time.
const PRETTIER_OPTIONS: prettier.Options = {
	printWidth: 350,
	tabWidth: 4,
	useTabs: true,
	singleQuote: true,
	// In a multi-line operator chain the operator starts the line (`&& b`).
	experimentalOperatorPosition: 'start',
	plugins: [
		pipeParentheses,
	],
};

const IGNORE_FOLDERS: RegExp = /(^|\/)(node_modules|dist|\.nx|\.angular|@prisma-types|backup|coverage|tmp)\//;
const HTML_FILE: RegExp = /\.html$/;

// Angular templates not named `*.component.html`. markup_fmt would treat them as plain HTML (see the header).
// Add to this when a new template naming convention shows up.
const ANGULAR_ALIAS: RegExp = /\.(page|layout)\.html$/;

const IGNORE_MARKER: string = '<!-- fmt-html-ignore';

/**
 * Whether the file opts out of formatting with `<!-- fmt-html-ignore … -->` as its first line.
 *
 * @param { string } source
 */
const ignored = (source: string): boolean => source.trimStart().startsWith(IGNORE_MARKER);

/**
 * The file name to give dprint: relative to the repo root, and `*.page.html` / `*.layout.html` renamed to
 * `*.component.html` so markup_fmt treats them as Angular. Relative because with an absolute path dprint
 * checks that the file exists, which fails for the made-up name and for an unsaved editor buffer.
 *
 * @param { string } filePath
 */
const angularName = (filePath: string): string => {
	const relativeName: string = path.isAbsolute(filePath) ? path.relative(REPO_ROOT, filePath) : filePath;

	return ANGULAR_ALIAS.test(relativeName) ? `${relativeName}.component.html` : relativeName;
};

type TParser = '__ng_binding' | '__ng_action' | '__ng_interpolation';

// `attribute`: the expression is an attribute value (a multi-line one is moved onto its own lines).
interface IEdit {
	start: number;
	end: number;
	parser: TParser;
	attribute: boolean;
}

/**
 * Collects the source position of every expression in a parsed template.
 *
 * @param { ReadonlyArray<TmplAstNode> } nodes
 */
const collectExpressions = (nodes: ReadonlyArray<TmplAstNode>): IEdit[] => {
	const edits: IEdit[] = [];
	/**
	 * Records the expression(s) in a binding value: one per `{{ }}` for an interpolation, otherwise the whole value.
	 *
	 * @param { ASTWithSource | null | undefined } value
	 * @param { boolean } isAttribute
	 */
	const binding = (
		value: ASTWithSource | null | undefined,
		isAttribute: boolean = false,
	): void => {
		if (!value) {
			return;
		}
		if (value.ast instanceof Interpolation) {
			for (const expression of value.ast.expressions) {
				edits.push({ start: expression.sourceSpan.start, end: expression.sourceSpan.end, parser: '__ng_interpolation', attribute: false });
			}
		} else {
			edits.push({ start: value.sourceSpan.start, end: value.sourceSpan.end, parser: '__ng_binding', attribute: isAttribute });
		}
	};
	/**
	 * Records a bound attribute's value.
	 *
	 * @param { TmplAstBoundAttribute } boundAttribute
	 */
	const attribute = (boundAttribute: TmplAstBoundAttribute): void => binding(boundAttribute.value instanceof ASTWithSource ? boundAttribute.value : undefined, true);
	/**
	 * Visits each child, if there are any.
	 *
	 * @param { ReadonlyArray<TmplAstNode> | undefined } children
	 */
	const visitAll = (children: ReadonlyArray<TmplAstNode> | undefined): void => {
		for (const child of children ?? []) {
			visit(child);
		}
	};
	/**
	 * Records every expression in `node` and below: bindings, event handlers, text interpolations, control-flow heads.
	 *
	 * @param { TmplAstNode } node
	 */
	const visit = (node: TmplAstNode): void => {
		if ((node instanceof TmplAstElement) || (node instanceof TmplAstTemplate)) {
			// For a `*directive` element Angular creates a wrapping Template node that
			// repeats the element's inputs/outputs. Only its template attrs are new.
			const structural: boolean = (node instanceof TmplAstTemplate) && (node.templateAttrs.length > 0);
			if (structural) {
				for (const templateAttribute of (node as TmplAstTemplate).templateAttrs) {
					if (templateAttribute instanceof TmplAstBoundAttribute) {
						attribute(templateAttribute);
					}
				}
			} else {
				for (const input of node.inputs) {
					attribute(input);
				}
				for (const output of node.outputs) {
					edits.push({ start: output.handlerSpan.start.offset, end: output.handlerSpan.end.offset, parser: '__ng_action', attribute: true });
				}
			}
			visitAll(node.children);
		} else if (node instanceof TmplAstBoundText) {
			binding(node.value instanceof ASTWithSource ? node.value : undefined);
		} else if (node instanceof TmplAstIfBlock) {
			for (const branch of node.branches) {
				binding(branch.expression instanceof ASTWithSource ? branch.expression : undefined);
				visitAll(branch.children);
			}
		} else if (node instanceof TmplAstForLoopBlock) {
			binding(node.expression);
			binding(node.trackBy);
			visitAll(node.children);
			visitAll(node.empty?.children);
		} else if (node instanceof TmplAstSwitchBlock) {
			binding(node.expression instanceof ASTWithSource ? node.expression : undefined);
			for (const group of node.groups) {
				for (const case_ of group.cases) {
					binding(case_.expression instanceof ASTWithSource ? case_.expression : undefined);
				}
				visitAll(group.children);
			}
		} else if (node instanceof TmplAstLetDeclaration) {
			binding(node.value instanceof ASTWithSource ? node.value : undefined);
		} else if (node instanceof TmplAstDeferredBlock) {
			visitAll(node.children);
			visitAll(node.placeholder?.children);
			visitAll(node.loading?.children);
			visitAll(node.error?.children);
		}
	};
	visitAll(nodes);
	const seen: Set<number> = new Set();

	return edits.filter((edit: IEdit) => {
		if (seen.has(edit.start)) {
			return false;
		}
		seen.add(edit.start);

		return true;
	});
};

/**
 * Pass 2: formats every expression in `html`. Prettier prints a multi-line
 * result starting at column 0, so the extra lines are indented one level
 * deeper than the line the expression starts on, and a multi-line attribute
 * value is moved onto its own lines:
 *
 *     [invalid]="
 *         spc.controls.setPoint.invalid
 *         || spc.hasError('highAlarmRequired')"
 *
 * Exceptions: an object/array literal stays on the attribute line
 * (`="{` ... `}"`), and an expression that already starts on its own line
 * (a multi-line `{{ }}`) keeps its indentation.
 *
 * @param { string } markup
 * @param { string } fileName
 */
const formatExpressions = async (
	markup: string,
	fileName: string,
): Promise<string> => {
	const parsed: ParsedTemplate = parseTemplate(markup, fileName, { preserveWhitespaces: true });

	if ((parsed.errors?.length ?? 0) > 0) {
		return markup;
	}

	let out: string = markup;
	// Last expression first, so the offsets of the earlier ones stay valid.
	for (const edit of collectExpressions(parsed.nodes).sort((a: IEdit, b: IEdit) => b.start - a.start)) {
		const source: string = markup.slice(edit.start, edit.end);
		let formatted: string;
		try {
			formatted = (await prettier.format(source, { ...PRETTIER_OPTIONS, parser: edit.parser })).trim();
		} catch {
			continue;
		}

		if (!formatted.includes('\n')) {
			out = out.slice(0, edit.start) + formatted + out.slice(edit.end);
			continue;
		}

		const lineStart: number = markup.lastIndexOf('\n', edit.start) + 1;
		const lineIndent: string = markup.slice(lineStart).match(/^[ \t]*/)?.[0] ?? '';
		const ownLine: boolean = lineStart + lineIndent.length === edit.start;

		// An object/array literal stays on the attribute line (`="{` ... `}"`), with the closing bracket at the attribute's indentation.
		const isLiteral: boolean = /^[[{]/.test(formatted);
		const indent: string = ownLine || isLiteral ? lineIndent : `${lineIndent}    `;
		const body: string = formatted.replace(/\n/g, `\n${indent}`);

		out = out.slice(0, edit.start) + (edit.attribute && !isLiteral ? `\n${indent}${body}` : body) + out.slice(edit.end);
	}

	return out;
};

type TFormatResult =
	{
		ok: true;
		out: string;
	}
	// 'rejected': dprint refused the file (`detail` is markup_fmt's message) or
	// its output kept changing. 'spawn-failure': dprint is missing or crashed.
	| {
		ok: false;
		reason: 'rejected' | 'spawn-failure';
		detail: string;
	};

// markup_fmt re-indents the `<!--` line but leaves the comment body verbatim, so space-indented comment bodies
// (commented-out markup, `*** Section` banners) stay spaces. Four spaces is one level here.
const indentCommentBodies = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, (comment: string) => comment.replace(/^(\t*)((?: {4})+)/gm, (_: string, tabs: string, spaces: string) => tabs + '\t'.repeat(spaces.length / 4)));

/**
 * Runs both passes on one document until the output stops changing.
 *
 * @param { string } source
 * @param { string } filePath
 */
const format = async (
	source: string,
	filePath: string,
): Promise<TFormatResult> => {
	/**
	 * One round of both passes.
	 *
	 * @param { string } input
	 */
	const runOnce = async (input: string): Promise<TFormatResult> => {
		const result: SpawnSyncReturns<string> = spawnSync(
			process.execPath,
			[DPRINT_LAUNCHER, 'fmt', '--stdin', angularName(filePath), '--config', DPRINT_CONFIG],
			{ input, encoding: 'utf8', maxBuffer: 1e8 },
		);
		if (result.error !== undefined) {
			console.error(result.error.message);

			return { ok: false, reason: 'spawn-failure', detail: result.error.message };
		}
		if (result.status !== 0) {
			return { ok: false, reason: 'rejected', detail: result.stderr.trim() };
		}

		return { ok: true, out: indentCommentBodies(await formatExpressions(result.stdout, angularName(filePath))) };
	};

	// Repeat until the output stops changing: a multi-line `{{ }}` is only
	// joined into one line on the pass after its expression became one line.
	// Like dprint's own file mode, give up after a few tries.
	let previous: TFormatResult = await runOnce(source);
	for (let pass: number = 0; (pass < 4) && previous.ok; pass++) {
		const next: TFormatResult = await runOnce(previous.out);
		if (!next.ok) {
			return next;
		}
		if (next.out === previous.out) {
			return next;
		}
		previous = next;
	}

	return previous.ok ? { ok: false, reason: 'rejected', detail: 'output keeps changing between passes' } : previous;
};

// `syntax error 'expected keyword 'as'' at line 27, column 47` -> `file:27:47: expected keyword 'as'`
const MARKUP_FMT_ERROR: RegExp = /^syntax error '(.*)' at line (\d+), column (\d+)$/;

/**
 * One line for the terminal: `file:line:col: message` when markup_fmt gave a position, else `file: message`.
 *
 * @param { string } filePath
 * @param { string } failureMessage
 */
const describe = (
	filePath: string,
	failureMessage: string,
): string => {
	const match: RegExpMatchArray | null = failureMessage.match(MARKUP_FMT_ERROR);

	return match ? `${filePath}:${match[2]}:${match[3]}: ${match[1]}` : `${filePath}: ${failureMessage}`;
};

const stdinIndex: number = process.argv.indexOf('--stdin');

if (stdinIndex !== -1) {
	const name: string = process.argv[stdinIndex + 1] ?? 'stdin.component.html';
	const input: string = readFileSync(0, 'utf8').replace(/\r\n/g, '\n');

	if (ignored(input)) {
		process.stdout.write(input);
		process.exit(0);
	}

	const result: TFormatResult = await format(input, name);
	if (!result.ok) {
		// On a non-zero exit the editor leaves the buffer alone, which is what
		// we want for both kinds of failure.
		console.error(describe(name, result.detail));
		process.exit(1);
	}
	process.stdout.write(result.out);
	process.exit(0);
}

const check: boolean = process.argv.includes('--check');

let files: string[] = process.argv.slice(2).filter((argument: string) => argument !== '--check');

if (files.length === 0) {
	files = execSync('git ls-files \'*.html\'', { encoding: 'utf8', maxBuffer: 1e8 })
		.trim()
		.split('\n');
}

files = files.filter((file: string) => HTML_FILE.test(file) && !IGNORE_FOLDERS.test(file));

let failed: boolean = false;

for (const file of files) {
	let source: string;
	try {
		// Windows checkouts have CRLF; dprint emits LF. Compare on LF and leave line endings to git.
		source = readFileSync(file, 'utf8')
			.replace(/\r\n/g, '\n');
	} catch {
		failed = true;
		console.error(`Could not read ${file}`);

		continue;
	}

	if (ignored(source)) {
		continue;
	}

	const result: TFormatResult = await format(source, file);
	if (!result.ok) {
		if (result.reason === 'spawn-failure') {
			failed = true;
			continue;
		}
		failed = true;
		console.error(`ERROR: ${describe(file, result.detail)}\n       File left unformatted. Fix the template, or if it is valid Angular that markup_fmt cannot parse yet, add \`<!-- fmt-html-ignore: <reason> -->\` at the top.`);

		continue;
	}

	if (result.out === source) {
		continue;
	}

	if (check) {
		failed = true;
		console.error(`ERROR: ${file}: not formatted (run \`bun run format:html\`).`);

		continue;
	}

	writeFileSync(file, result.out);
}

process.exit(failed ? 1 : 0);
