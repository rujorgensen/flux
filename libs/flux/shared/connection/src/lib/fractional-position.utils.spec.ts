import { describe, expect, it } from 'bun:test';
import { positionBetween } from './fractional-position.utils';

describe('positionBetween', () => {
	it('sorts strictly between its bounds, also after many inserts at one place', () => {
		let low: string = '';
		let high: string = positionBetween('', '');
		const made: string[] = [high];

		// Insert at the front 200 times, then between the first two 200 times.
		for (let i: number = 0; i < 200; i++) {
			high = positionBetween('', high);
			made.push(high);
		}

		low = made.at(-1)!;
		high = made.at(-2)!;

		for (let i: number = 0; i < 200; i++) {
			const middle: string = positionBetween(low, high);
			expect(middle > low).toBe(true);
			expect(middle < high).toBe(true);
			expect(middle.endsWith('0')).toBe(false);
			low = middle;
		}
	});

	it('appends after the last position', () => {
		let last: string = positionBetween('', '');

		for (let i: number = 0; i < 300; i++) {
			const next: string = positionBetween(last, '');
			expect(next > last).toBe(true);
			last = next;
		}
	});

	it('finds a position between neighbors that differ by one digit', () => {
		const middle: string = positionBetween('V0V', 'V1');

		expect(middle > 'V0V').toBe(true);
		expect(middle < 'V1').toBe(true);
	});
});
