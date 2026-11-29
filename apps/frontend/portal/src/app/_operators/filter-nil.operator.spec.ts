import { describe, expect, it } from 'vitest';
import { firstValueFrom, of, toArray } from 'rxjs';
import { filterNil } from './filter-nil.operator';

describe('filterNil', () => {
    it('drops null and undefined, and keeps falsy values', async () => {
        const values: number[] = await firstValueFrom(
            of(1, null, 0, undefined, 2).pipe(filterNil(), toArray()),
        );

        expect(values).toEqual([1, 0, 2]);
    });
});
