import type { JSX } from 'react';
import {
  SegmentedControl,
  type SegmentedControlOption,
} from '../primitives/SegmentedControl';

export interface StatusCountItem<TStatus extends string> {
  readonly status: TStatus;
  readonly label: string;
  readonly count: number;
}

export interface StatusCountsProps<TStatus extends string> {
  readonly items: readonly StatusCountItem<TStatus>[];
  readonly total: number;
  readonly selected: TStatus | null;
  readonly onSelect: (status: TStatus | null) => void;
  readonly allLabel?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
}

const ALL_VALUE = 'all';

export function StatusCounts<TStatus extends string>({
  items,
  total,
  selected,
  onSelect,
  allLabel = 'All',
  ariaLabel = 'Filter by status',
  testId,
}: StatusCountsProps<TStatus>): JSX.Element {
  const count = (value: number): JSX.Element => (
    <span className="tabular-nums fg-tertiary">{value}</span>
  );
  const options: SegmentedControlOption<TStatus | typeof ALL_VALUE>[] = [
    {
      value: ALL_VALUE,
      label: allLabel,
      trailing: count(total),
      ...(testId === undefined ? {} : { dataTestId: `${testId}-all` }),
    },
    ...items
      .filter((item) => item.count > 0 || item.status === selected)
      .map((item) => ({
        value: item.status,
        label: item.label,
        trailing: count(item.count),
        ...(testId === undefined
          ? {}
          : { dataTestId: `${testId}-${item.status}` }),
      })),
  ];
  return (
    <SegmentedControl<TStatus | typeof ALL_VALUE>
      value={selected ?? ALL_VALUE}
      options={options}
      onChange={(next): void => onSelect(next === ALL_VALUE ? null : next)}
      label={ariaLabel}
      width="content"
      {...(testId === undefined ? {} : { dataTestId: testId })}
    />
  );
}
