import type { JSX } from 'react';
import { SegmentedControl } from './SegmentedControl';

/** The available presentations for a tree-backed list. */
export type TreeListView = 'tree' | 'list';

/** Props for a control that switches between tree and list presentation. */
export interface TreeListToggleProps {
  readonly value: TreeListView;
  readonly onChange: (next: TreeListView) => void;
  /** Accessible group name. */
  readonly label: string;
  readonly treeLabel: string;
  readonly listLabel: string;
  /** Track test id; the options get `<id>-tree` and `<id>-list`. */
  readonly dataTestId: string;
  /** Track sizing mode; defaults to `control`. */
  readonly width?: 'control' | 'fill' | 'content';
}

/** A segmented control for choosing tree or list presentation. */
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
