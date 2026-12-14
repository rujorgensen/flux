// The pre-pass of the dprint wrapper in tools/fmt-ts.ts (where the rules are documented), runs before dprint.
import ts from 'typescript';
import {
	alignMarker,
	applyInsertions,
	BLANK_BEFORE_MARKER,
	BREAK_MARKER,
	DECORATOR_MARKER,
	type IInsertion,
	type TTypeScriptFileName,
	leadingComments,
	lineOf,
	OPEN_BLANK_MARKER,
	OPEN_MARKER,
	parse,
	SEMI_MARKER,
	trailingComments,
	visualWidth,
} from './common';

// The brackets around a list that can be empty.
type TBracketPair = ['(', ')'] | ['[', ']'] | ['{', '}'];

const LOGICAL: Set<ts.SyntaxKind> = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken]);
const COMPARISON: Set<ts.SyntaxKind> = new Set([
	ts.SyntaxKind.LessThanToken,
	ts.SyntaxKind.LessThanEqualsToken,
	ts.SyntaxKind.GreaterThanToken,
	ts.SyntaxKind.GreaterThanEqualsToken,
	ts.SyntaxKind.EqualsEqualsToken,
	ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.InstanceOfKeyword,
	ts.SyntaxKind.InKeyword,
]);

/**
 * Finds where the markers go, and the edits of the parenthesis and operator rules. Everything is found through the
 * TS AST, so nothing inside a string or template literal is touched. A marker is a comment dprint has to keep,
 * which the post-pass removes again, leaving the author's line break. The parenthesis and operator rules edit the
 * text directly instead, since dprint keeps parentheses and operators that are already there.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
const markerInsertions = (
	file: TTypeScriptFileName,
	source: string,
): IInsertion[] => {
	// With parent nodes, as the class member check needs `node.parent` to tell a method from an object literal method.
	const sourceFile: ts.SourceFile = parse(file, source, true);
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
	 * Rule 1: marks an empty `()` / `[]` / `{}` the author split over several lines, so dprint keeps it open. With
	 * `expand`, a collapsed `()` is opened up instead (the class member convention).
	 *
	 * @param { number } listPosition
	 * @param { number } listEnd
	 * @param { boolean } expand
	 * @param { TBracketPair } brackets
	 */
	const emptyPair = (
		listPosition: number,
		listEnd: number,
		expand: boolean,
		brackets: TBracketPair,
	): void => {
		const [openChar, closeChar]: TBracketPair = brackets;
		const open: number = source.lastIndexOf(openChar, listPosition);
		const close: number = source.indexOf(closeChar, listEnd);
		if ((open === -1) || (close === -1)) {
			return;
		}
		const inner: string = source.slice(open + 1, close);
		if (/^[ \t]*\n[\s]*$/.test(inner)) {
			const blank: boolean = /\n[ \t]*\n/.test(inner);
			insertions.push({ offset: open + 1, text: blank ? OPEN_BLANK_MARKER : OPEN_MARKER });
		} else if (expand && (inner === '')) {
			// A collapsed `()` on a class member gets the line break the convention asks for. The marker brings its
			// own newline, so the text ends up exactly as if the author had written the break.
			insertions.push({ offset: open + 1, text: `${OPEN_MARKER}\n` });
		}
	};

	/**
	 * Checks whether a function is a class member: a method, constructor or accessor, or a function assigned to a
	 * class field.
	 *
	 * @param { ts.SignatureDeclaration } node
	 */
	const isClassMemberFunction = (
		node: ts.SignatureDeclaration,
	): boolean => {
		const owner: ts.Node = ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node.parent : node;

		return (ts.isMethodDeclaration(owner) || ts.isConstructorDeclaration(owner) || ts.isGetAccessor(owner)
			|| ts.isSetAccessor(owner) || ts.isPropertyDeclaration(owner))
			&& (ts.isClassDeclaration(owner.parent) || ts.isClassExpression(owner.parent));
	};

	/**
	 * Checks a node against each rule and queues the edits it needs, then moves on to its children.
	 *
	 * @param { ts.Node } node
	 */
	const visit = (
		node: ts.Node,
	): void => {
		// Rule 18: an arrow body in parentheses, with the `(` ending its line. dprint drops the parentheses around an array
		// literal and pulls the `[` up onto the `=>` line. A marker after the `(` makes it keep them.
		if (ts.isArrowFunction(node) && ts.isParenthesizedExpression(node.body)) {
			const open: number = node.body.getStart(sourceFile);
			if (/^\([ \t]*\n/.test(source.slice(open))) {
				insertions.push({ offset: open + 1, text: BREAK_MARKER });
			}
		}
		// Rule 3: an arrow body on its own line stays there. Only expression bodies, a block body's `{` belongs on the `=>` line.
		if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
			const arrowEnd: number = node.equalsGreaterThanToken.end;
			if (line(node.body.getStart(sourceFile)) > line(arrowEnd)) {
				insertions.push({ offset: arrowEnd, text: BREAK_MARKER });
			}
		}
		// Rule 1: empty pairs split over several lines stay open (see emptyPair).
		if (ts.isFunctionLike(node) && (node.parameters.length === 0)) {
			emptyPair(node.parameters.pos, node.parameters.end, isClassMemberFunction(node), ['(', ')']);
		}
		// Rule 6: a blank line between parameters stays, and one goes in before a decorated parameter.
		if (ts.isFunctionLike(node)) {
			for (let index: number = 1; index < node.parameters.length; index++) {
				const previous: ts.ParameterDeclaration = node.parameters[index - 1];
				const current: ts.ParameterDeclaration = node.parameters[index];
				const comma: number = source.indexOf(',', previous.end);
				const gap: string = source.slice(comma + 1, current.getStart(sourceFile));
				// Only when the comma ends its line. A trailing comment after it would swallow the marker.
				if ((comma === -1) || !/^[ \t]*\n/.test(gap)) {
					continue;
				}
				const decorated: boolean = (ts.getDecorators(current)?.length ?? 0) > 0;
				if (decorated || /^[ \t]*\n[ \t]*\n/.test(gap)) {
					insertions.push({ offset: comma + 1, text: OPEN_BLANK_MARKER });
				}
			}
		}
		// Rule 1: the same for empty argument lists, arrays, objects and class bodies.
		const emptyLists: [ts.NodeArray<ts.Node> | undefined, TBracketPair][] = [
			[(ts.isCallExpression(node) || ts.isNewExpression(node)) ? node.arguments : undefined, ['(', ')']],
			[ts.isArrayLiteralExpression(node) ? node.elements : undefined, ['[', ']']],
			[ts.isObjectLiteralExpression(node) ? node.properties : undefined, ['{', '}']],
			[(ts.isClassDeclaration(node) || ts.isClassExpression(node)) ? node.members : undefined, ['{', '}']],
		];
		for (const [list, brackets] of emptyLists) {
			if (list?.length === 0) {
				emptyPair(list.pos, list.end, false, brackets);
			}
		}
		if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && (node.arguments !== undefined) && (node.arguments.length > 0)) {
			// Rule 8: a `)` on its own line after a multi-line last argument (usually a hanging arrow). dprint pulls it up.
			const last: ts.Expression = node.arguments[node.arguments.length - 1];
			const close: number = source.lastIndexOf(')', node.end - 1);
			if ((close > last.end) && (line(close) > line(last.end)) && (line(last.getStart(sourceFile)) < line(last.end))) {
				// After a trailing comma if there is one. Otherwise the comma ends up inside the marker comment, and
				// dprint adds a second one.
				const comma: number = source.slice(last.end, close).indexOf(',');
				insertions.push({ offset: comma === -1 ? last.end : last.end + comma + 1, text: BREAK_MARKER });
			}
		}
		if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && (node.members.length > 0)) {
			// Rule 5: a blank line after the `{` and before the `}`. The marker goes at the end of the line, after any
			// trailing comment there. When a member shares the line, the marker brings its own line break.
			const open: number = source.lastIndexOf('{', node.members.pos);
			const close: number = source.lastIndexOf('}', node.end - 1);
			const first: number = node.members[0].getStart(sourceFile);
			const last: number = node.members[node.members.length - 1].end;
			if (line(first) > line(open)) {
				insertions.push({ offset: source.indexOf('\n', open), text: OPEN_BLANK_MARKER });
			} else {
				insertions.push({ offset: open + 1, text: `${OPEN_BLANK_MARKER}\n` });
			}
			if (line(close) > line(last)) {
				insertions.push({ offset: source.lastIndexOf('\n', close), text: OPEN_BLANK_MARKER });
			} else {
				insertions.push({ offset: last, text: `${OPEN_BLANK_MARKER}\n` });
			}
			// Rule 17: a blank line before every decorated member except the first, above any comments in front of it.
			// dprint keeps blank lines between members, so a plain newline is enough.
			for (let index: number = 1; index < node.members.length; index++) {
				const member: ts.ClassElement = node.members[index];
				if ((ts.getDecorators(member as ts.HasDecorators)?.length ?? 0) === 0) {
					continue;
				}
				const start: number = ts.getLeadingCommentRanges(source, member.pos)?.[0]?.pos ?? member.getStart(sourceFile);
				const lineStart: number = source.lastIndexOf('\n', start - 1) + 1;
				if ((line(node.members[index - 1].end) < line(start)) && !/\n[ \t]*\n$/.test(source.slice(0, lineStart))) {
					insertions.push({ offset: lineStart, text: '\n' });
				}
			}
		}
		if (ts.isConditionalExpression(node)) {
			// Rule 11: `(x) ? a : b` becomes `x ? a : b`, when the parentheses hold just a simple operand (no operators, no
			// comments).
			const layers: ts.ParenthesizedExpression[] = [];
			let inner: ts.Expression = node.condition;
			while (ts.isParenthesizedExpression(inner)) {
				layers.push(inner);
				inner = inner.expression;
			}
			const simple: boolean = ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)
				|| ts.isCallExpression(inner) || ts.isNonNullExpression(inner) || (inner.kind === ts.SyntaxKind.ThisKeyword)
				|| (ts.isPrefixUnaryExpression(inner) && (inner.operator === ts.SyntaxKind.ExclamationToken));
			const clean: boolean = layers.every((parens: ts.ParenthesizedExpression) =>
				/^\s*$/.test(source.slice(parens.getStart(sourceFile) + 1, parens.expression.getStart(sourceFile)))
				&& /^\s*$/.test(source.slice(parens.expression.end, parens.end - 1)),
			);
			if (simple && clean) {
				for (const parens of layers) {
					insertions.push({ offset: parens.end - 1, text: '', remove: 1 });
					insertions.push({ offset: parens.getStart(sourceFile), text: '', remove: 1 });
				}
			}
			// Rule 13: a nested ternary gets its own parentheses, and dprint then indents it one level deeper.
			for (const branch of [node.whenTrue, node.whenFalse]) {
				if (ts.isConditionalExpression(branch)) {
					insertions.push({ offset: branch.end, text: ')' });
					insertions.push({ offset: branch.getStart(sourceFile), text: '(' });
				}
			}
			// Rule 23: `c ?\n // x\n a` becomes `c\n // x\n ? a`. dprint would make the comment trail the `?` / `:`, then
			// move it in front of the operator on the next run. The operator goes right in front of its branch instead.
			// ponytail: skipped for a nested ternary branch, as rule 13's `(` goes in at the same offset.
			for (const [token, branch] of [[node.questionToken, node.whenTrue], [node.colonToken, node.whenFalse]] as [ts.Node, ts.Expression][]) {
				const gap: string = source.slice(token.end, branch.getStart(sourceFile));
				if (gap.includes('\n') && (gap.includes('//') || gap.includes('/*')) && !ts.isConditionalExpression(branch)) {
					insertions.push({ offset: branch.getStart(sourceFile), text: `${token.getText(sourceFile)} ` });
					insertions.push({ offset: token.getStart(sourceFile), text: '', remove: 1 });
				}
			}
		}
		if (ts.isBinaryExpression(node) && LOGICAL.has(node.operatorToken.kind)) {
			// Rule 10: a comparison next to `&&` / `||` gets its own parentheses.
			for (const operand of [node.left, node.right]) {
				if (ts.isBinaryExpression(operand) && COMPARISON.has(operand.operatorToken.kind)) {
					insertions.push({ offset: operand.end, text: ')' });
					insertions.push({ offset: operand.getStart(sourceFile), text: '(' });
				}
			}
		}
		if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
			// Rule 16: `a | /* c */ b` and `a /* c */ | b` both become `a /* c */ | b`: the operator goes right in front of a
			// member that has a comment before it.
			const children: ReadonlyArray<ts.Node> = node.getChildren(sourceFile)[0]?.getChildren(sourceFile) ?? [];
			for (const [index, child] of children.entries()) {
				const member: ts.Node | undefined = children[index + 1];
				// oxlint-disable-next-line typescript/no-unnecessary-condition -- children[index + 1] is undefined for the last child
				if ((child.kind !== ts.SyntaxKind.BarToken) && (child.kind !== ts.SyntaxKind.AmpersandToken) || (member === undefined)) {
					continue;
				}
				const previous: ts.Node | undefined = children[index - 1];
				// oxlint-disable-next-line typescript/no-unnecessary-condition -- children[-1] is undefined for the first child
				const gap: string = source.slice(previous?.end ?? child.getStart(sourceFile), member.getStart(sourceFile));
				if ((gap.includes('//') || gap.includes('/*')) && !/^\s*$/.test(source.slice(child.end, member.getStart(sourceFile)))) {
					insertions.push({ offset: member.getStart(sourceFile), text: `${source[child.getStart(sourceFile)]} ` });
					insertions.push({ offset: child.getStart(sourceFile), text: '', remove: 1 });
				}
			}
		}
		if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && (node.arguments !== undefined) && (node.arguments.length > 1)) {
			// Rule 19: one argument per line, when the author broke the line between two of them.
			const callArguments: ts.NodeArray<ts.Expression> = node.arguments;
			const open: number = callArguments.pos - 1;
			const brokenBetween: boolean = callArguments.some((argument: ts.Expression, index: number) => (index > 0) && (line(argument.getStart(sourceFile)) > line(callArguments[index - 1].end)));
			if ((source[open] === '(') && brokenBetween && (line(callArguments[0].getStart(sourceFile)) === line(open))) {
				insertions.push({ offset: open + 1, text: '\n' });
			}
		}
		if (ts.isArrayLiteralExpression(node) && (node.elements.length > 0)) {
			// Rule 14: a multi-line array opens after the `[`. dprint then gives each element its own line.
			const open: number = node.getStart(sourceFile);
			if ((line(open) !== line(node.end)) && (line(node.elements[0].getStart(sourceFile)) === line(open))) {
				insertions.push({ offset: open + 1, text: '\n' });
			}
		}
		// Rule 2: a `;` on its own line, whatever the statement ends with (`)`, a property, a literal, ...). Only when
		// there's nothing but whitespace before it, so a comment is never pulled onto a line.
		if (!ts.isEmptyStatement(node) && (source[node.end - 1] === ';')) {
			const children: ReadonlyArray<ts.Node> = node.getChildren(sourceFile);
			const previousEnd: number = children.at(-2)?.end ?? -1;
			if (
				(children.at(-1)?.kind === ts.SyntaxKind.SemicolonToken) && (previousEnd !== -1)
				&& /^[ \t]*\n\s*$/.test(source.slice(previousEnd, node.end - 1))
				&& /^[ \t]*(?:\n|$)/.test(source.slice(node.end))
			) {
				insertions.push({ offset: previousEnd, text: `; ${SEMI_MARKER}`, remove: node.end - previousEnd });
			}
		}
		// Rule 4: a parameter decorator on its own line stays there.
		if (ts.isParameter(node)) {
			for (const decorator of ts.getDecorators(node) ?? []) {
				// At the end of the line, so the marker doesn't swallow a trailing comment after the decorator.
				if (/^[ \t]*(\/\/[^\n]*)?\n/.test(source.slice(decorator.end))) {
					insertions.push({ offset: source.indexOf('\n', decorator.end), text: DECORATOR_MARKER });
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);

	for (const comment of leadingComments(sourceFile, source)) {
		// Rule 12: the author's blank line before the comment. The marker gets a line of its own right above the comment,
		// below the blank line, so it can't collide with a trailing comment or a lone `;` up there. Removing the
		// marker turns its line back into a single blank line, whether dprint kept the original or not.
		const previousEnd: number = source.slice(0, comment.pos).replace(/[ \t\r\n]+$/, '').length;
		if ((previousEnd === 0) || !/\n[ \t\r]*\n/.test(source.slice(previousEnd, comment.pos))) {
			continue;
		}
		const indent: string = source.slice(source.lastIndexOf('\n', comment.pos) + 1, comment.pos);
		insertions.push({ offset: comment.pos, text: `${BLANK_BEFORE_MARKER}\n${indent}` });
	}

	// Rule 9: a trailing comment with two or more spaces (or a tab) before it keeps its column.
	for (const position of trailingComments(sourceFile, source).values()) {
		const lineStart: number = source.lastIndexOf('\n', position) + 1;
		const before: string = source.slice(lineStart, position);
		if (/\S(?:[ \t]{2,}|\t)$/.test(before)) {
			insertions.push({ offset: position + 2, text: alignMarker(visualWidth(before)) });
		}
	}

	return insertions;
};

/**
 * Runs the pre-pass. dprint gets the marked text to format.
 *
 * @param { TTypeScriptFileName } file
 * @param { string } source
 */
export const markText = (
	file: TTypeScriptFileName,
	source: string,
): string => applyInsertions(source, markerInsertions(file, source));
