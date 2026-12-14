// Helpers shared by the pre-pass (mark.ts) and the post-pass (post.ts) of the dprint wrapper in tools/fmt-ts.ts.
import ts from 'typescript';

// The name of a TypeScript or JavaScript file, the only kinds of file the wrapper formats.
export type TTypeScriptFileName = `${string}.${'ts' | 'tsx' | 'mts' | 'cts' | 'js' | 'mjs'}`;

/**
 * Checks whether a file name points to a TypeScript or JavaScript file.
 *
 * @param { string } file
 */
export const isTypeScriptFileName = (
	file: string,
): file is TTypeScriptFileName => /\.(?:ts|tsx|mts|cts|js|mjs)$/.test(file);

export interface IInsertion {
	offset: number;
	text: string;
	// How many characters at `offset` the text replaces. Leave out for a plain insertion.
	remove?: number;
}

/**
 * Applies the insertions to `source`, starting from the end of the file, so one insertion can't move the offset
 * of another that's still to come. Insertions at the same offset are applied in list order.
 *
 * @param { string } source
 * @param { IInsertion[] } insertions
 */
export const applyInsertions = (
	source: string,
	insertions: IInsertion[],
): string => {
	let out: string = source;
	for (const { offset, text, remove } of insertions.sort((a: IInsertion, b: IInsertion): number => b.offset - a.offset)) {
		out = `${out.slice(0, offset)}${text}${out.slice(offset + (remove ?? 0))}`;
	}

	return out;
};

/**
 * Parses a file into a TypeScript AST. Pass `setParentNodes` when the caller needs `node.parent`.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 * @param { boolean } setParentNodes
 */
export const parse = (
	file: TTypeScriptFileName,
	source: string,
	setParentNodes: boolean = false,
): ts.SourceFile =>
	ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		setParentNodes,
		file.endsWith('.tsx') ? ts.ScriptKind.TSX : (/\.[mc]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS),
	);

/**
 * Collects the nodes under `root` that match `predicate`, in source order (a node comes before the nodes inside it).
 *
 * @param { ts.Node } root
 * @param { (node: ts.Node) => node is T } predicate
 */
export const collectNodes = <T extends ts.Node>(
	root: ts.Node,
	predicate: (node: ts.Node) => node is T,
): T[] => {
	const found: T[] = [];

	/**
	 * Keeps the node if it matches, then moves on to its children.
	 *
	 * @param { ts.Node } node
	 */
	const visit = (
		node: ts.Node,
	): void => {
		if (predicate(node)) {
			found.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(root);

	return found;
};

/**
 * Gets the (zero-based) line a position is on.
 *
 * @param { ts.SourceFile } sourceFile
 * @param { number } position
 */
export const lineOf = (
	sourceFile: ts.SourceFile,
	position: number,
): number => sourceFile.getLineAndCharacterOfPosition(position).line;

/**
 * Gets the indentation of the line a position is on.
 *
 * @param { string } source
 * @param { number } position
 */
export const indentOf = (
	source: string,
	position: number,
): string => /^[ \t]*/.exec(source.slice(source.lastIndexOf('\n', position - 1) + 1))?.[0] ?? '';

/**
 * The width of a text as shown in the editor: a tab moves on to the next multiple of 4 (dprint's indent width).
 *
 * @param { string } text
 */
export const visualWidth = (
	text: string,
): number => {
	let column: number = 0;
	for (const char of text) {
		column = char === '\t' ? (Math.floor(column / 4) + 1) * 4 : column + 1;
	}
	return column;
};

/**
 * Calls `atLeaf` for every leaf of the AST (tokens and identifiers), which are the nodes comments are attached to.
 *
 * @param { ts.SourceFile } sourceFile
 * @param { (node: ts.Node) => void } atLeaf
 */
const forEachLeaf = (
	sourceFile: ts.SourceFile,
	atLeaf: (node: ts.Node) => void,
): void => {
	/**
	 * Calls `atLeaf` on a node without children, otherwise moves on to its children.
	 *
	 * @param { ts.Node } node
	 */
	const visit = (
		node: ts.Node,
	): void => {
		const children: ReadonlyArray<ts.Node> = node.getChildren(sourceFile);
		if (children.length === 0) {
			atLeaf(node);
		}
		for (const child of children) {
			visit(child);
		}
	};
	visit(sourceFile);
};

/**
 * Finds the trailing `//` comments, by line, giving the offset of each `//`. They're found from the token in front
 * of them, so a `//` inside a string, template or regex is never mistaken for one.
 *
 * @param { ts.SourceFile } sourceFile
 * @param { string } source
 */
export const trailingComments = (
	sourceFile: ts.SourceFile,
	source: string,
): Map<number, number> => {
	const byLine: Map<number, number> = new Map();
	forEachLeaf(sourceFile, (node: ts.Node): void => {
		for (const range of ts.getTrailingCommentRanges(source, node.end) ?? []) {
			if (range.kind === ts.SyntaxKind.SingleLineCommentTrivia) {
				byLine.set(lineOf(sourceFile, range.pos), range.pos);
			}
		}
	});

	return byLine;
};

/**
 * Finds every comment that comes before a token, in source order and without duplicates. They're found from the
 * token after them, so a `//` or `/*` inside a string, template or regex is never mistaken for one.
 *
 * @param { ts.SourceFile } sourceFile
 * @param { string } source
 */
export const leadingComments = (
	sourceFile: ts.SourceFile,
	source: string,
): ts.CommentRange[] => {
	const byPosition: Map<number, ts.CommentRange> = new Map();
	forEachLeaf(sourceFile, (node: ts.Node): void => {
		for (const range of ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []) {
			byPosition.set(range.pos, range);
		}
	});

	return [...byPosition.values()].sort((a: ts.CommentRange, b: ts.CommentRange): number => a.pos - b.pos);
};

/*
 * The markers: The strings are pieced together, so they don't appear as-is in these files. Otherwise the wrapper
 * would strip its own source when it formats itself.
 */
export const KEEP: string = '__dprint_keep_';
export const BREAK_MARKER: string = ` // ${KEEP}break__`;
// The line break after a parameter decorator. Removed a little differently, see STRIPS.
export const DECORATOR_MARKER: string = ` // ${KEEP}deco__`;
export const OPEN_MARKER: string = ` // ${KEEP}open__`;
export const OPEN_BLANK_MARKER: string = ` // ${KEEP}open_blank__`;
export const SEMI_MARKER: string = `// ${KEEP}semi__`;
// Stands in for a blank line the author put before a comment, on a line of its own right above the comment.
export const BLANK_BEFORE_MARKER: string = `// ${KEEP}blank_before__`;
/**
 * Builds the marker that goes right after the `//` of a column-aligned trailing comment, remembering the column
 * it should be put back on. It lives inside the comment text, that dprint doesn't touch.
 *
 * @param { number } column
 */
export const alignMarker = (
	column: number,
): string => ` ${KEEP}align_${column}__`;
export const MARKED_ALIGN: RegExp = new RegExp(`^//[ \\t]*${KEEP}align_(\\d+)__[ \\t]*`);
export const ANY_ALIGN: RegExp = new RegExp(`//[ \\t]*${KEEP}align_\\d+__[ \\t]*`, 'g');

export const MARKED_SEMI: RegExp = new RegExp(`;[ \\t]*// ${KEEP}semi__`, 'g');

// How the markers are removed: A marker on a line of its own takes the line with it, one at the end of a line is just removed.
// Either way, the line break it protects stays where it was. Blank-line markers put the blank line back.
export const STRIPS: [RegExp, string][] = [
	// The marker's line becomes the blank line. Otherwise every run would add another one and the output would never settle.
	[new RegExp(`\\n(?:[ \\t]*\\n)*[ \\t]*// ${KEEP}blank_before__[ \\t]*\\n`, 'g'), '\n\n'],
	// dprint pulls a comment between `}` and `else`, or between `|` and a union member, up onto that line, including the marker.
	// Cut it off there and put the author's blank line back.
	[new RegExp(`[ \\t]*// ${KEEP}blank_before__[ \\t]*\\n(?:[ \\t]*\\n)*`, 'g'), '\n\n'],
	// Leaves exactly one blank line, whether or not dprint kept the author's. The blank lines after the marker have to be
	// removed too: replacing the marker with a plain '\n' would add a line on every run wherever dprint kept the original,
	// causing the output to never settle.
	[new RegExp(`\\n?[ \\t]*// ${KEEP}open_blank__[ \\t]*(?:\\n[ \\t]*)*(?=\\n)`, 'g'), '\n'],
	[new RegExp(`\\n[ \\t]*// ${KEEP}(?:break|open|deco)__(?=\\n)`, 'g'), ''],
	// A marker between a decorator and its parameter leaves dprint's separating space at the start of the next line
	// (only after the last decorator, stacked ones doesn't get any). Give that line the decorator line's indent.
	[new RegExp(`^([ \\t]*)(\\S[^\\n]*?)[ \\t]*// ${KEEP}deco__\\n[ \\t]*`, 'gm'), '$1$2\n$1'],
	[new RegExp(`[ \\t]*// ${KEEP}(?:break|open|deco)__`, 'g'), ''],
];
