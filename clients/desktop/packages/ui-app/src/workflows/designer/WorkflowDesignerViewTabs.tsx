import type { JSX } from 'react';
import {
  SegmentedControl,
  type TreeListView,
} from '@canopy/ui-shared/primitives';

const TREE_UNAVAILABLE_REASON = 'Widen the Designer to use Tree view.';

export function WorkflowDesignerViewTabs({
  panelId,
  value,
  treeUnavailable,
  onChange,
}: {
  readonly panelId: string;
  readonly value: TreeListView | null;
  readonly treeUnavailable: boolean;
  readonly onChange: (view: TreeListView) => void;
}): JSX.Element {
  const reasonId = `${panelId}-tree-unavailable`;
  return (
    <>
      {treeUnavailable && (
        <span id={reasonId} className="sr-only">
          {TREE_UNAVAILABLE_REASON}
        </span>
      )}
      <SegmentedControl
        label="Designer view"
        semantics="tabs"
        dataTestId="workflow-designer-view"
        value={value}
        onChange={onChange}
        activateSelectedOnNavigation={treeUnavailable}
        animateSelection={false}
        options={[
          {
            value: 'tree',
            label: 'Tree',
            id: `${panelId}-tree`,
            controls: panelId,
            dataTestId: 'workflow-designer-view-tree',
            unavailable: treeUnavailable,
            ...(treeUnavailable
              ? {
                  describedBy: reasonId,
                  tooltip: <span aria-hidden>{TREE_UNAVAILABLE_REASON}</span>,
                }
              : { tooltip: 'Tree view' }),
          },
          {
            value: 'list',
            label: 'List',
            id: `${panelId}-list`,
            controls: panelId,
            dataTestId: 'workflow-designer-view-list',
          },
        ]}
      />
    </>
  );
}
