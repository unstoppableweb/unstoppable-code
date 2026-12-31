import type { PanelDropEdge, PanelSplitDirection } from '@canopy/protocol';
import { usePanelLayoutStore } from './panel-layout-store';
import { shownPanelLayout, type IsPanelTabHidden } from './shown-panel-layout';

export function splitDirectionToDropEdge(
  direction: PanelSplitDirection,
): PanelDropEdge {
  switch (direction) {
    case 'up':
      return 'top';
    case 'down':
      return 'bottom';
    case 'left':
      return 'left';
    case 'right':
      return 'right';
  }
}

export function splitGroupMovingActiveTab(
  layoutKey: string,
  groupId: string,
  direction: PanelSplitDirection,
  isTabHidden?: IsPanelTabHidden,
): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[layoutKey];
  const group =
    layout === undefined
      ? undefined
      : shownPanelLayout(layout.viewModel, isTabHidden).groups.find(
          (candidate) => candidate.groupId === groupId,
        );

  const edge = splitDirectionToDropEdge(direction);
  if (
    group !== undefined &&
    group.tabs.length > 1 &&
    group.activePanelId !== null &&
    store.canMovePanel(layoutKey, group.activePanelId, groupId, edge)
  ) {
    store.movePanel(layoutKey, group.activePanelId, groupId, edge);
    return;
  }

  store.splitGroup(layoutKey, groupId, direction);
}
