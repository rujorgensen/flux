// The post-pass of the dprint wrapper in tools/fmt-ts.ts (where the rules are documented), runs on dprint's output.
import ts from 'typescript';
import {
	type IInsertion,
	type TTypeScriptFileName,
	ANY_ALIGN,
	applyInsertions,
	collectNodes,
	indentOf,
	KEEP,
	lineOf,
	MARKED_ALIGN,
	MARKED_SEMI,
	parse,
	STRIPS,
	trailingComments,
	visualWidth,
} from './common';

/**
 * Removes the markers the pre-pass placed, leaving the line breaks they protected.
 *
 * @param { string } source
 */
const stripText = (
	source: string,
): string => {
	let out: string = source;
	for (const [pattern, replacement] of STRIPS) {
		out = out.replace(pattern, replacement);
	}

	return out.replace(MARKED_SEMI, (_match: string, offset: number, whole: string) => `\n${indentOf(whole, offset)};`);
};

/**
 * Finds what to fix up in dprint's output. dprint undoes these fixes on every run and this redoes them, so the
 * result is stable.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
const postInsertions = (
	file: TTypeScriptFileName,
	source: string,
): IInsertion[] => {
	const sourceFile: ts.SourceFile = parse(file, source);
	const insertions: IInsertion[] = [];

	/**
	 * Gets the (zero-based) line a position is on.
	 *
	 * @param { number } position
	 */
	const line = (
		position: number,
	): number => lineOf(sourceFile, position);

	/**
	 * Looks for a `;` / `,` to put back, a leading `|` / `&` to remove and an arrow body to indent, then moves
	 * on to the children.
	 *
	 * @param { ts.Node } node
	 */
	const visit = (
		node: ts.Node,
	): void => {
		if (ts.isTypeLiteralNode(node) && (node.members.length > 0)) {
			// Rule 7: a single-line type literal gets back the `;` after its last member, which dprint drops.
			const last: ts.TypeElement = node.members[node.members.length - 1];
			const singleLine: boolean = line(node.getStart(sourceFile)) === line(node.end);
			if (singleLine && !/[;,]$/.test(source.slice(last.getStart(sourceFile), last.end))) {
				insertions.push({ offset: last.end, text: ';' });
			}
		}
		if ((ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) && (node.types.length > 0)) {
			// Rule 15: a leading `|` / `&` (the type starts with it) goes, along with the whitespace up to the first member.
			const start: number = node.getStart(sourceFile);
			const first: number = node.types[0].getStart(sourceFile);
			if (((source[start] === '|') || (source[start] === '&')) && /^\s*$/.test(source.slice(start + 1, first))) {
				insertions.push({ offset: start, text: '', remove: first - start });
			}
		}
		if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && (node.arguments !== undefined) && (node.arguments.length > 0)) {
			// Rule 8: a call whose `)` is on a later line than its last argument gets a trailing `,`, which dprint drops when
			// the first argument doesn't start on a new line.
			const last: ts.Expression = node.arguments[node.arguments.length - 1];
			const close: number = source.lastIndexOf(')', node.end - 1);
			// Only whitespace and comments sit between the last argument and the `)`. With the comments cut out,
			// any `,` left is the real one.
			const between: string = source.slice(last.end, close).replaceAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
			if ((close > last.end) && (line(close) > line(last.end)) && !between.includes(',')) {
				insertions.push({ offset: last.end, text: ',' });
			}
		}
		if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
			// Rule 3: an expression body kept on its own line is left on the indent of the `=>` line when it's in
			// parentheses or an array literal, or when a multi-line signature ends on that line. Indent each line of
			// the body one level, except lines inside a template literal.
			const bodyStart: number = node.body.getStart(sourceFile);
			const arrowLineStart: number = source.lastIndexOf('\n', node.equalsGreaterThanToken.pos) + 1;
			const bodyLineStart: number = source.lastIndexOf('\n', bodyStart) + 1;
			const arrowIndent: number = indentOf(source, arrowLineStart).length;
			// Comment lines between the `=>` and the body, which dprint also leaves on the `=>` line's indent.
			for (let lineStart: number = source.indexOf('\n', arrowLineStart) + 1; (lineStart !== 0) && (lineStart < bodyLineStart); lineStart = source.indexOf('\n', lineStart) + 1) {
				if (/^[ \t]*\/[/*]/.test(source.slice(lineStart)) && (indentOf(source, lineStart).length <= arrowIndent)) {
					insertions.push({ offset: lineStart, text: '\t' });
				}
			}
			if ((bodyLineStart > arrowLineStart) && (indentOf(source, bodyLineStart).length <= arrowIndent)) {
				const templates: ts.Node[] = collectNodes(node.body, (inner: ts.Node): inner is ts.Node =>
					ts.isNoSubstitutionTemplateLiteral(inner) || ts.isTemplateHead(inner) || ts.isTemplateMiddle(inner) || ts.isTemplateTail(inner),
				);
				for (let lineStart: number = bodyLineStart; (lineStart !== 0) && (lineStart < node.body.end); lineStart = source.indexOf('\n', lineStart) + 1) {
					if (!templates.some((template: ts.Node) => (lineStart > template.getStart(sourceFile)) && (lineStart < template.end))) {
						insertions.push({ offset: lineStart, text: '\t' });
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);

	return insertions;
};

/**
 * Rule 9: pads each marked trailing comment back to the column the author had it on, or to one space when the code no
 * longer fits in front of it, and removes the markers. Runs last, after the `;` / `,` are back, so the padding is
 * measured on the final text.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
const alignTrailingComments = (
	file: TTypeScriptFileName,
	source: string,
): string => {
	if (!source.includes(`${KEEP}align_`)) {
		return source;
	}
	const sourceFile: ts.SourceFile = parse(file, source);
	const lines: string[] = source.split('\n');
	for (const [line, position] of trailingComments(sourceFile, source)) {
		const column: number = position - (source.lastIndexOf('\n', position) + 1);
		const comment: string = lines[line].slice(column);
		const tag: RegExpExecArray | null = MARKED_ALIGN.exec(comment);
		if (tag === null) {
			continue;
		}
		const code: string = lines[line].slice(0, column).trimEnd();
		const text: string = comment.slice(tag[0].length);
		// Pad to the marked column as the editor shows it, not by character count, or every run drifts by 3 per tab
		lines[line] = `${code}${' '.repeat(Math.max(1, Number(tag[1]) - visualWidth(code)))}//${text === '' ? '' : ` ${text}`}`;
	}

	// A marker dprint moved onto a line of its own isn't trailing anymore, so just drop it.
	return lines.join('\n').replace(ANY_ALIGN, '// ');
};

// Rule 20: an array with more elements than this is data (mock bytes, fixtures), and keeps its rows.
const DATA_ARRAY_MIN_ELEMENTS: number = 30;

/**
 * Checks whether a node is a data array (rule 20).
 *
 * @param { ts.Node } node
 */
const isDataArray = (
	node: ts.Node,
): node is ts.ArrayLiteralExpression => ts.isArrayLiteralExpression(node) && (node.elements.length > DATA_ARRAY_MIN_ELEMENTS);

/**
 * Records the rows of each data array in the file: for each element, whether it shares a line with the one before
 * it. Only counts when there's nothing but whitespace between them, so a comment never ends up inline.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
const dataArrayRows = (
	file: TTypeScriptFileName,
	source: string,
): boolean[][] => {
	const sourceFile: ts.SourceFile = parse(file, source);

	return collectNodes(sourceFile, isDataArray).map((array: ts.ArrayLiteralExpression) =>
		array.elements.map((element: ts.Expression, index: number) => {
			if (index === 0) {
				return false;
			}
			const comma: number = source.indexOf(',', array.elements[index - 1].end);

			return /^[ \t]*$/.test(source.slice(comma + 1, element.getStart(sourceFile)));
		}),
	);
};

/**
 * Puts the elements of each data array back on the rows the author wrote them on, since dprint gives each element
 * its own line. Leaves an array alone if its number of elements has changed since the rows were recorded.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 * @param { boolean[][] } rows
 */
const joinDataArrayRows = (
	file: TTypeScriptFileName,
	source: string,
	rows: boolean[][],
): string => {
	if (rows.length === 0) {
		return source;
	}
	const sourceFile: ts.SourceFile = parse(file, source);
	const joins: IInsertion[] = [];
	for (const [arrayIndex, array] of collectNodes(sourceFile, isDataArray).entries()) {
		const flags: boolean[] | undefined = rows[arrayIndex];
		// oxlint-disable-next-line typescript/no-unnecessary-condition -- rows can be shorter than the arrays found
		if (flags?.length !== array.elements.length) {
			continue;
		}
		for (const [index, element] of array.elements.entries()) {
			// oxlint-disable-next-line typescript/no-unnecessary-condition -- elements[-1] is undefined for the first element
			const comma: number = source.indexOf(',', array.elements[index - 1]?.end ?? 0);
			const start: number = element.getStart(sourceFile);
			if (flags[index] && /^\s*$/.test(source.slice(comma + 1, start))) {
				joins.push({ offset: comma + 1, text: ' ', remove: start - comma - 1 });
			}
		}
	}

	return applyInsertions(source, joins);
};

// Rule 21: whether a multi-line `<...>` list hugs its `<` (first item on the `<` line) and its `>` (right after the
// last item). Undefined for a single-line list.
type TAngleHug = { open: boolean; close: boolean; } | undefined;

/**
 * Gets the `<...>` list of a node, if it has one: type arguments (`Pick<...>`, `f<...>()`) or type parameters
 * (`class A<...>`).
 *
 * @param { ts.Node } node
 */
const angleList = (
	node: ts.Node,
): ts.NodeArray<ts.Node> | undefined => {
	const list: ts.NodeArray<ts.Node> | undefined = (node as { typeArguments?: ts.NodeArray<ts.Node>; }).typeArguments
		?? (node as { typeParameters?: ts.NodeArray<ts.Node>; }).typeParameters;

	return ((list !== undefined) && (list.length > 0)) ? list : undefined;
};

/**
 * Collects every `<...>` list in the file, in source order.
 *
 * @param { ts.SourceFile } sourceFile
 */
const angleLists = (
	sourceFile: ts.SourceFile,
): ts.NodeArray<ts.Node>[] =>
	collectNodes(sourceFile, (node: ts.Node): node is ts.Node => angleList(node) !== undefined)
		.map((node: ts.Node) => angleList(node) as ts.NodeArray<ts.Node>);

/**
 * Finds the `<` and `>` of a list, and where its items start and end. Gives undefined when the brackets are
 * not where they should be.
 *
 * @param { ts.SourceFile } sourceFile
 * @param { string } source
 * @param { ts.NodeArray<ts.Node> } list
 */
const angleBounds = (
	sourceFile: ts.SourceFile,
	source: string,
	list: ts.NodeArray<ts.Node>,
): { lt: number; gt: number; first: number; last: number; } | undefined => {
	const lt: number = list.pos - 1;
	const last: number = list[list.length - 1].end;
	const gt: number = last + (/^[\s,]*/.exec(source.slice(last))?.[0].length ?? 0);
	if ((source[lt] !== '<') || (source[gt] !== '>')) {
		return undefined;
	}

	return { lt, gt, first: list[0].getStart(sourceFile), last };
};

/**
 * Records, for each `<...>` list in the file, whether the author wrote it hugging its `<` and its `>` (rule 21).
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
const angleHugs = (
	file: TTypeScriptFileName,
	source: string,
): TAngleHug[] => {
	const sourceFile: ts.SourceFile = parse(file, source);

	return angleLists(sourceFile).map((list: ts.NodeArray<ts.Node>): TAngleHug => {
		const bounds: ReturnType<typeof angleBounds> = angleBounds(sourceFile, source, list);
		if ((bounds === undefined) || (lineOf(sourceFile, bounds.lt) === lineOf(sourceFile, bounds.gt))) {
			return undefined;
		}

		return {
			open: lineOf(sourceFile, bounds.lt) === lineOf(sourceFile, bounds.first),
			close: lineOf(sourceFile, bounds.last) === lineOf(sourceFile, bounds.gt),
		};
	});
};

/**
 * Puts back the `<` / `>` hugs dprint broke up. When a single item hugs both brackets, it also moves back the
 * indent level the brackets no longer add. Leaves the file alone if the number of lists has changed since
 * they were recorded.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 * @param { TAngleHug[] } hugs
 */
const joinAngleHugs = (
	file: TTypeScriptFileName,
	source: string,
	hugs: TAngleHug[],
): string => {
	const sourceFile: ts.SourceFile = parse(file, source);
	const lists: ts.NodeArray<ts.Node>[] = angleLists(sourceFile);
	if (lists.length !== hugs.length) {
		return source;
	}
	const joins: IInsertion[] = [];
	for (const [index, list] of lists.entries()) {
		const hug: TAngleHug = hugs[index];
		const bounds: ReturnType<typeof angleBounds> = angleBounds(sourceFile, source, list);
		if ((hug === undefined) || (bounds === undefined)) {
			continue;
		}
		const { lt, gt, first, last }: NonNullable<ReturnType<typeof angleBounds>> = bounds;
		// Only whitespace in between, so a comment is never pulled onto a line.
		const openBroken: boolean = hug.open && /^\s*\n\s*$/.test(source.slice(lt + 1, first));
		// dprint may add a `,` before a `>` it put on a line of its own. That goes too.
		const closeBroken: boolean = hug.close && /^,?\s*\n\s*$/.test(source.slice(last, gt));
		if (openBroken) {
			joins.push({ offset: lt + 1, text: '', remove: first - lt - 1 });
		}
		if (closeBroken) {
			joins.push({ offset: last, text: '', remove: gt - last });
		}
		if ((openBroken || closeBroken) && hug.open && hug.close && (list.length === 1)) {
			// ponytail: also dedents lines inside a multi-line template literal type; handle if one ever shows up here.
			for (let lineStart: number = source.indexOf('\n', first) + 1; (lineStart !== 0) && (lineStart < last); lineStart = source.indexOf('\n', lineStart) + 1) {
				if (source.startsWith('\t', lineStart)) {
					joins.push({ offset: lineStart, text: '', remove: 1 });
				}
			}
		}
	}

	return applyInsertions(source, joins);
};

/**
 * Rule 22: when a call's `)` sits alone right under a line starting with the last argument's own closer, on the
 * same indent, moves it up next to that closer so the two don't stack in one column.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
const hugStackedClosers = (
	file: TTypeScriptFileName,
	source: string,
): string => {
	const sourceFile: ts.SourceFile = parse(file, source);
	const joins: IInsertion[] = [];
	const calls: (ts.CallExpression | ts.NewExpression)[] = collectNodes(sourceFile, (node: ts.Node): node is ts.CallExpression | ts.NewExpression =>
		(ts.isCallExpression(node) || ts.isNewExpression(node)) && ((node.arguments?.length ?? 0) > 0),
	);
	for (const call of calls) {
		const last: ts.Expression = (call.arguments as ts.NodeArray<ts.Expression>).at(-1) as ts.Expression;
		const close: number = source.lastIndexOf(')', call.end - 1);
		const lastLine: string = source.slice(source.lastIndexOf('\n', last.end - 1) + 1, last.end);
		// Only whitespace and maybe a `,` between them, so a comment is never pulled onto a line.
		if (/^,?[ \t]*\n[ \t]*$/.test(source.slice(last.end, close)) && /^[ \t]*[)\]}]/.test(lastLine) && (indentOf(source, close) === indentOf(source, last.end))) {
			joins.push({ offset: last.end, text: '', remove: close - last.end });
		}
	}

	return applyInsertions(source, joins);
};

// What dprint loses of the author's layout, recorded from the source before it's formatted (rules 20 and 21).
export interface IAuthorLayout {
	dataRows: boolean[][];
	angleHugs: TAngleHug[];
}

/**
 * Records what dprint loses of the author's layout (rules 20 and 21), before the file is formatted.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
export const authorLayout = (
	file: TTypeScriptFileName,
	source: string,
): IAuthorLayout => ({ dataRows: dataArrayRows(file, source), angleHugs: angleHugs(file, source) });

/**
 * Runs the whole post-pass on dprint's output.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 * @param { IAuthorLayout } layout
 */
export const postProcess = (
	file: TTypeScriptFileName,
	source: string,
	layout: IAuthorLayout,
): string => {
	const stripped: string = stripText(source);
	const out: string = hugStackedClosers(file, applyInsertions(stripped, postInsertions(file, stripped)));

	return alignTrailingComments(file, joinAngleHugs(file, joinDataArrayRows(file, out, layout.dataRows), layout.angleHugs));
};
