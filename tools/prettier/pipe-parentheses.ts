/*
 * Prettier plugin for Angular expressions: keeps the parentheses and line breaks the author wrote,
 * and always parenthesizes a compound pipe input.
 *
 * Prettier removes parentheses it considers redundant, so `!a || (b === 0)` becomes `!a || b === 0`
 * and, since `|` binds loosest, `(a + b) | translate` becomes `a + b | translate`.
 * Both are correct and both hide grouping the author put there on purpose.
 *
 * Three rules:
 *
 *  1. An expression the author wrapped in parentheses stays wrapped (the parser marks these with `extra.parenthesized`).
 *
 *  2. A pipe input that is not a single term (binary/logical/ternary/assignment/unary/`;`-chain) is wrapped even if the author didn't:
 *       {{ (notification.msgRef + 'Grp') | translate }}
 *       {{ (a ? b : c) | translate }}
 *       {{ user.name | translate | capitalizeFirst }}   (single term, no parentheses)
 *
 *  3. A ternary, operator chain (`+`, `&&`, ...) or array literal written over several lines stays on several lines.
 *      (Prettier already does this for object literals.)
 *       {{
 *           probeMeasurementType !== undefined
 *               ? (probeUnitType | probeUnitWithMeasurementTypeDisplay: probeMeasurementType)
 *               : ('enum.EProbeMeasurementType_S.999' | translate)
 *       }}
 *
 * How: the plugin wraps prettier's built-in estree printer (the one the `angular` parser passes expressions to).
 * For rules 1 and 2 it inserts ParenthesizedExpression nodes into the syntax tree before printing, and the printer prints
 * those with parentheses. For rule 3 it tells the printer to break the line at that ternary/chain/array, the same way it
 * would if the expression were too long to fit on one line.
 */
import type { AstPath, Doc, ParserOptions, Plugin, Printer } from 'prettier';
import * as estree from 'prettier/plugins/estree';

interface INode {
	[key: string]: unknown;
	type: string;
	start: number;
	end: number;
	extra?: {
		parenthesized?: boolean;
	};
}

// The printer's callback for printing a child node, as prettier passes it to `print`.
type TPrint = (selector?: string | string[]) => Doc;

// `AstPath.call` with a spread of property names; its own typing has one overload per arity.
interface IChainPath {
	call(callback: TPrint, ...names: string[]): Doc;
}

interface IPrintedGroup {
	type: 'group';
	contents: Doc;
	break: boolean;
}

// Expression types that get parentheses when used as a pipe input (rule 2). Anything else
// (a name, property access, call, literal, another pipe) is a single term and stays as it is.
const COMPOUND: ReadonlySet<string> = new Set([
	'BinaryExpression',
	'LogicalExpression',
	'ConditionalExpression',
	'AssignmentExpression',
	'UnaryExpression',
	'NGChainedExpression',
]);

/**
 * Whether `value` is a syntax-tree node (anything with a string `type`).
 *
 * @param { unknown } value
 */
const isNode = (value: unknown): value is INode => (value !== null) && (typeof value === 'object') && (typeof (value as INode).type === 'string');

/**
 * Wraps `node` in parentheses. Clears its `parenthesized` flag so a node reached twice (the parser shares subtrees) is not wrapped twice.
 *
 * @param { INode } node
 */
const wrap = (node: INode): INode => {
	if (node.extra?.parenthesized === true) {
		node.extra.parenthesized = false;
	}

	return {
		type: 'ParenthesizedExpression',
		expression: node,
		start: node.start,
		end: node.end,
		loc: node.loc,
		range: node.range,
	};
};

// Parentheses around a whole expression (`(click)="(x = 1)"`, `[a]="(b)"`) don't group anything, and prettier
// has its own rules for those (it always adds them around an event-handler statement that is not a plain
// call or assignment). So rule 1 skips the outermost expression and only keeps parentheses inside it.
const ROOT: ReadonlySet<string> = new Set(['NGRoot', 'NGChainedExpression']);

/**
 * Applies rules 1 and 2 to `node` and its children. Gives back the node to put in the parent's slot (itself or a wrapper).
 *
 * @param { INode } node
 * @param { INode } parent
 */
const visit = (
	node: INode,
	parent: INode,
): INode => {
	for (const key of Object.keys(node)) {
		// `right` of a pipe is its name; the parser flags it as parenthesized whenever the whole pipe was, and a name never needs parentheses.
		if (
			(key === 'loc')
			|| (key === 'range')
			|| (key === 'extra')
			|| (
				(key === 'right')
				&& (node.type === 'NGPipeExpression')
			)
		) {
			continue;
		}

		const child: unknown = node[key];
		if (Array.isArray(child)) {
			node[key] = child.map((item: unknown) => (isNode(item) ? visit(item, node) : item));
		} else if (isNode(child)) {
			node[key] = visit(child, node);
		}
	}
	if (
		(node.type === 'NGPipeExpression')
		&& isNode(node.left)
		&& COMPOUND.has(node.left.type)
	) {
		node.left = wrap(node.left);
	}

	return (node.extra?.parenthesized === true)
			&& (node.type !== 'ParenthesizedExpression')
			&& !ROOT.has(parent.type)
		? wrap(node)
		: node;
};

const base: Printer = estree.printers.estree;

/**
 * The outermost `group` in prettier's layout of an expression (the group deciding its line breaks).
 *
 * @param { Doc } printed
 */
const firstGroup = (printed: Doc): IPrintedGroup | undefined => {
	if (Array.isArray(printed)) {
		for (const part of printed) {
			const found: IPrintedGroup | undefined = firstGroup(part);
			if (found) {
				return found;
			}
		}

		return undefined;
	}
	if (typeof printed !== 'object') {
		return undefined;
	}

	return printed.type === 'group' ? (printed as IPrintedGroup) : firstGroup((printed as { contents?: Doc; }).contents ?? []);
};

/** Operator precedence, lowest first (same order as prettier's table). */
const PRECEDENCE: Record<string, number> = {
	'??': 0,
	'||': 1,
	'&&': 2,
	'==': 3,
	'===': 3,
	'!=': 3,
	'!==': 3,
	'<': 4,
	'>': 4,
	'<=': 4,
	'>=': 4,
	'in': 4,
	'instanceof': 4,
	'+': 5,
	'-': 5,
	'*': 6,
	'/': 6,
	'%': 6,
	'**': 7,
};
const MULTIPLICATIVE: ReadonlySet<string> = new Set(['*', '/', '%']);
const EQUALITY: RegExp = /^[!=]==?$/;

/**
 * Whether prettier prints `child` in the same flat chain as `parent` (`a + b - c` yes, `a * b + c` no). Same rule as prettier's `shouldFlatten`.
 *
 * @param { string } outerOperator
 * @param { string } innerOperator
 */
const flattens = (
	outerOperator: string,
	innerOperator: string,
): boolean =>
	(PRECEDENCE[outerOperator] === PRECEDENCE[innerOperator])
	&& (outerOperator !== '**')
	&& !(EQUALITY.test(outerOperator) && EQUALITY.test(innerOperator))
	&& !(MULTIPLICATIVE.has(outerOperator) && MULTIPLICATIVE.has(innerOperator) && (outerOperator !== innerOperator));

/**
 * Whether `node` is an operator expression (`a + b`, `a && b`).
 *
 * @param { INode } node
 */
const isChain = (node: INode): boolean => (node.type === 'BinaryExpression') || (node.type === 'LogicalExpression');

/**
 * Property paths to the operands of an operator chain. `a + b + c` is parsed as `(a + b) + c`, so they are
 * `['right']` (c), `['left', 'right']` (b), `['left', 'left']` (a). Stops following `left` where `flattens` says no.
 *
 * @param { INode } chain
 */
const leafSelectors = (
	chain: INode,
): string[][] => {
	const leaves: string[][] = [];
	let prefix: string[] = [];
	let current: INode = chain;

	while (isNode(current.left) && isChain(current.left) && flattens(current.operator as string, current.left.operator as string)) {
		leaves.push([...prefix, 'right']);
		prefix = [...prefix, 'left'];
		current = current.left;
	}
	leaves.push([...prefix, 'right'], [...prefix, 'left']);

	return leaves;
};

/**
 * Forces a line break at every `group` in `printed`, except inside the parts listed in `keep` (the operands).
 *
 * @param { Doc } printed
 * @param { ReadonlySet<Doc> } operands
 */
const breakAllExcept = (
	printed: Doc,
	operands: ReadonlySet<Doc>,
): void => {
	if ((typeof printed !== 'object') || operands.has(printed)) {
		return;
	}
	if (Array.isArray(printed)) {
		for (const part of printed) {
			breakAllExcept(part, operands);
		}

		return;
	}
	if (printed.type === 'group') {
		(printed as IPrintedGroup).break = true;
	}
	breakAllExcept((printed as { contents?: Doc; }).contents ?? [], operands);
};

/**
 * Whether the author wrote `node` over more than one line.
 *
 * @param { INode } node
 * @param { ParserOptions } options
 */
const spansLines = (
	node: INode,
	options: ParserOptions,
): boolean => options.originalText.slice(node.start, node.end).includes('\n');

// Expression types that keep the author's line breaks (rule 3).
const KEEP_MULTILINE: ReadonlySet<string> = new Set(['ConditionalExpression', 'BinaryExpression', 'LogicalExpression', 'ArrayExpression']);

export const pipeParentheses: Plugin = {
	printers: {
		estree: {
			...base,
			print(path: AstPath<INode>, options: ParserOptions, print: TPrint, ...rest: unknown[]): Doc {
				const node: INode = path.node;
				// Prettier's own parentheses are a group that breaks together with broken content (`(` newline ... newline `)`); a
				// multi-line chain in parentheses (a pipe input, rule 2) should keep the parentheses on the first and last line.
				if ((node.type === 'ParenthesizedExpression') && isNode(node.expression) && KEEP_MULTILINE.has(node.expression.type) && spansLines(node.expression, options)) {
					return ['(', print('expression'), ')'];
				}
				const printed: Doc = (base.print as (...printerArguments: unknown[]) => Doc)(path, options, print, ...rest);
				// Nested ternaries and chained operators share the outermost node's group, so this finds nothing for them and the
				// outermost decides.
				if (KEEP_MULTILINE.has(node.type) && spansLines(node, options)) {
					if (isChain(node)) {
						// AstPath.call is typed with fixed-arity overloads; a spread needs the loose view.
						const chainPath: IChainPath = path as unknown as IChainPath;
						breakAllExcept(printed, new Set(leafSelectors(node).map((selector: string[]) => chainPath.call(print, ...selector))));
					} else {
						const group: IPrintedGroup | undefined = firstGroup(printed);
						if (group) {
							group.break = true;
						}
					}
				}

				return printed;
			},
			preprocess(ast: INode, options: ParserOptions): INode {
				const out: INode = base.preprocess ? (base.preprocess(ast, options) as INode) : ast;
				visit(out, { type: 'NGRoot', start: 0, end: 0 });

				return out;
			},
		},
	},
};
