import type { TreeListView } from '@canopy/ui-shared/primitives';
import { numberCards, type WorkflowDesignerNode } from './WorkflowDesigner';

export const DESIGNER_RESIZE_RAIL_WIDTH = 8;
export const TREE_VIEW_MINIMUM = 608;
export const LIST_VIEW_MINIMUM = 432;
export const DESIGNER_PANEL_MIN_WIDTH = 240;
export const DESIGNER_PANEL_MAX_WIDTH = 600;

export type DesignerStepPlacement = 'beside' | 'drill-in';

/** 384 beside Tree, 320 beside List. */
export function defaultDesignerPanelWidth(view: TreeListView): number {
  return view === 'tree' ? 384 : 320;
}

export function designerViewMinimum(view: TreeListView): number {
  return view === 'tree' ? TREE_VIEW_MINIMUM : LIST_VIEW_MINIMUM;
}

/** Keep the view usable before placing details beside it. */
export function designerStepPlacement(
  paneWidth: number,
  view: TreeListView,
): DesignerStepPlacement {
  if (paneWidth <= 0) return 'beside';
  return paneWidth -
    DESIGNER_RESIZE_RAIL_WIDTH -
    defaultDesignerPanelWidth(view) >=
    designerViewMinimum(view)
    ? 'beside'
    : 'drill-in';
}

/** Leave room for the view's minimum width, while preserving the default. */
export function designerPanelMaxWidth(
  paneWidth: number,
  view: TreeListView,
): number {
  if (paneWidth <= 0) return DESIGNER_PANEL_MAX_WIDTH;
  return Math.max(
    defaultDesignerPanelWidth(view),
    Math.min(
      DESIGNER_PANEL_MAX_WIDTH,
      paneWidth - DESIGNER_RESIZE_RAIL_WIDTH - designerViewMinimum(view),
    ),
  );
}

export function designerPanelWidth(
  paneWidth: number,
  view: TreeListView,
  chosenWidth: number | null,
): number {
  const requestedWidth = chosenWidth ?? defaultDesignerPanelWidth(view);
  return Math.min(
    designerPanelMaxWidth(paneWidth, view),
    Math.max(DESIGNER_PANEL_MIN_WIDTH, requestedWidth),
  );
}

export interface DesignerSelectableStep {
  readonly key: string;
  readonly jobId: string;
  readonly stepIndex: number;
}

/** Steps omitted from the editable set remain visible, but are not selectable. */
export function designerSelectableSteps(
  stack: { readonly nodes: readonly WorkflowDesignerNode[] },
  editableKeys?: ReadonlySet<string>,
): readonly DesignerSelectableStep[] {
  const numbers = numberCards(stack.nodes);
  const steps: DesignerSelectableStep[] = [];
  const visit = (nodes: readonly WorkflowDesignerNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'step') {
        if (editableKeys === undefined || editableKeys.has(node.key)) {
          steps.push({
            key: node.key,
            jobId: node.jobId,
            stepIndex: node.stepIndex,
          });
        }
      } else if (node.kind === 'parallel') {
        for (const column of node.columns) visit(column.nodes);
      } else if (node.kind === 'paths') {
        for (const path of node.paths) visit(path.nodes);
      } else if (node.kind === 'unsupported') {
        for (const layer of node.layers) {
          for (const job of layer) visit(job.nodes);
        }
      }
    }
  };
  visit(stack.nodes);
  steps.sort(
    (left, right) =>
      (numbers.get(left.key) ?? 0) - (numbers.get(right.key) ?? 0),
  );
  return steps;
}
