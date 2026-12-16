/**
 * List positions (ADR-0008): base-62 strings that sort as plain strings. Between
 * any two positions there is always another, so an insert never moves the other
 * elements, and inserts from two members commute. A tie sorts by element id.
 */

const DIGITS: string = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * A position after `before` and before `after`; '' means no bound on that side.
 * The result never ends in '0', so a later position can always sort below it.
 */
export const positionBetween = (
	before: string,
	after: string,
): string => {
	let upper: string | undefined = after === '' ? undefined : after;
	let result: string = '';

	for (let i: number = 0;; i++) {
		const low: number = i < before.length ? DIGITS.indexOf(before[i]!) : 0;
		const high: number = (upper !== undefined) && (i < upper.length) ? DIGITS.indexOf(upper[i]!) : DIGITS.length;

		if ((high - low) > 1) {
			return result + DIGITS[Math.floor((low + high) / 2)];
		}

		result += DIGITS[low];

		// The result is now below the upper bound at this digit, so the rest is free.
		if (high > low) {
			upper = undefined;
		}
	}
};
