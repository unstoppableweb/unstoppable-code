import type { JSX } from 'react';
import { SegmentedControl } from './SegmentedControl';

export type TreeListView = 'tree' | 'list';

export interface TreeListToggleProps {
  readonly value: TreeListView;
  readonly onChange: (next: TreeListView) => void;
  readonly label: string;
  readonly treeLabel: string;
  readonly listLabel: string;
  readonly dataTestId: string;
  readonly width?: 'control' | 'fill' | 'content';
}

export function TreeListToggle({
  value,
  onChange,
  label,
  treeLabel,
  listLabel,
  dataTestId,
  width = 'control',
}: TreeListToggleProps): JSX.Element {
  return (
    <SegmentedControl<'tree' | 'list'>
      label={label}
      value={value}
      width={width}
      dataTestId={dataTestId}
      options={[
        {
          value: 'tree',
          label: treeLabel,
          dataTestId: `${dataTestId}-tree`,
        },
        {
          value: 'list',
          label: listLabel,
          dataTestId: `${dataTestId}-list`,
        },
      ]}
      onChange={onChange}
    />
  );
}
