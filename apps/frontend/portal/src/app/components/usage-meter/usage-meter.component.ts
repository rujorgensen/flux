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
			<span class="value">{{ text() }}</span>
		</div>
		@if (limit(); as max) {
			<!-- A scalar in a known range: a meter (guide: progress-meters). The text above states the value. -->
			<meter
				min="0"
				[max]="max"
				[low]="max * 0.75"
				[high]="max * 0.9"
				optimum="0"
				[value]="value()"
				aria-hidden="true"
			></meter>
		}
	`,
	styles: `
		meter {
			appearance: none;
			display: block;
			width: 100%;
			height: 0.5rem;
			margin-top: 0.375rem;
			border: none;
			border-radius: 999px;
			background: var(--color-base-300);
			overflow: hidden;

			&::-webkit-meter-bar {
				height: 0.5rem;
				border: none;
				border-radius: 999px;
				background: var(--color-base-300);
			}

			&::-webkit-meter-optimum-value {
				border-radius: 999px;
				background: var(--color-primary);
			}

			&::-webkit-meter-suboptimum-value {
				border-radius: 999px;
				background: var(--color-warning);
			}

			&::-webkit-meter-even-less-good-value {
				border-radius: 999px;
				background: var(--color-error);
			}

			&::-moz-meter-bar {
				border-radius: 999px;
				background: var(--color-primary);
			}

			&:-moz-meter-sub-optimum::-moz-meter-bar {
				background: var(--color-warning);
			}

			&:-moz-meter-sub-sub-optimum::-moz-meter-bar {
				background: var(--color-error);
			}
		}

		.value {
			font-weight: 500;
			font-variant-numeric: tabular-nums;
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

}
