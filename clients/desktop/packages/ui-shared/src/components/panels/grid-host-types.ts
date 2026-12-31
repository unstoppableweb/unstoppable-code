import type {
  PanelCollapseEdge,
  PanelRootDropEdge,
} from '../../panels/registry-types';
import type { Box, Grid } from '../../panels/grid';
import type { PanelLeafView } from '../../panels/grid-leaf-adapter';

export interface PanelGridController {
  readonly grid: Grid<PanelLeafView>;
  readonly revision: number;
  getLeafElement(groupId: string): HTMLElement | null;
  readonly projectEdgeDrop?: (
    target: string | null,
    edge: PanelRootDropEdge,
    movingGroup?: string,
  ) => Box | null;
  getCollapsedBranches?(): readonly {
    groupIds: readonly string[];
    element: HTMLElement;
    edge: PanelCollapseEdge;
  }[];
}
