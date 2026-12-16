import {
	ChangeDetectionStrategy,
	Component,
	computed,
	input,
} from '@angular/core';
import { formatBytes } from '../../_services/broadcasts.service';

/** One usage against its limit, such as "141 MB of 10 GB", with a meter when there is a limit. */
@Component({
	selector: 'app-usage-meter',
	template: `
		<div class="flex justify-between gap-2 text-sm">
			<span>{{ label() }}</span>
			<span class="font-medium">{{ text() }}</span>
		</div>
		@if (limit(); as max) {
			<progress
				class="progress w-full"
				[class.progress-primary]="!full()"
				[class.progress-error]="full()"
				[value]="value()"
				[max]="max"
				[attr.aria-label]="label() + ': ' + text()"
			></progress>
		}
	`,
	host: {
		class: 'block',
	},
	changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UsageMeterComponent {

	public readonly label = input.required<string>();
	public readonly value = input.required<number>();
	/** No meter without a limit. */
	public readonly limit = input.required<number | undefined>();
	public readonly unit = input.required<'count' | 'bytes'>();

	protected readonly text = computed((): string => {
		const format = (n: number): string => (this.unit() === 'bytes') ? formatBytes(n) : n.toLocaleString('en-US');
		const max: number | undefined = this.limit();

		return (max === undefined) ? `${format(this.value())}, no limit` : `${format(this.value())} of ${format(max)}`;
	});

	/** 90 % or more of the limit. */
	protected readonly full = computed((): boolean => {
		const max: number | undefined = this.limit();

		return !!max && (this.value() >= (max * 0.9));
	});

}
