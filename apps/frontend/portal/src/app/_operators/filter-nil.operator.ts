import { type OperatorFunction, filter } from 'rxjs';

/**
 * Drops `null` and `undefined`, and narrows the type to match.
 */
export const filterNil = <T>(
): OperatorFunction<T, NonNullable<T>> =>
	filter((value: T): value is NonNullable<T> => (value !== null) && (value !== undefined));
