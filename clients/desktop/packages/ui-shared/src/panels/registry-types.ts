import type {
  PanelCollapseEdge,
  PanelDropEdge,
  PanelSplitDirection,
} from '@canopy/protocol';
import type { PanelCollapseAffordance } from './collapse-eligibility';
import { Direction } from './grid';

export type {
  PanelCollapseEdge,
  PanelCollapseAffordance,
  PanelDropEdge,
  PanelSplitDirection,
};

export type PanelRootDropEdge = Exclude<PanelDropEdge, 'center'>;

export interface PanelContentProps {
  readonly panelId: string;
  readonly kind: string;
  readonly instance?: Readonly<Record<string, string>>;
  readonly isActive: boolean;
  readonly isVisible: boolean;
}

export interface PanelDefinition<TContent> {
  readonly kind: string;
  readonly title: string;
  readonly icon?: TContent;
  readonly canPopOut: boolean;
  readonly isWindowBound: boolean;
  render(props: PanelContentProps): TContent;
}

export interface PanelTabModel {
  readonly panelId: string;
  readonly kind: string;
  readonly title: string;
  readonly instance?: Readonly<Record<string, string>>;
  readonly pinned?: boolean;
  readonly contentId?: string;
}

export interface PanelGroupModel {
  readonly groupId: string;
  readonly tabs: readonly PanelTabModel[];
  readonly activePanelId: string | null;
  readonly collapsed?: { readonly edge: PanelCollapseEdge };
  readonly collapseAffordance?: PanelCollapseAffordance;
}

export interface PanelLayoutViewModel {
  readonly groups: readonly PanelGroupModel[];
  readonly activeGroupId: string | null;
  readonly maximizedGroupId: string | null;
}

export interface PanelExpandGroupOptions {
  readonly gesture?: 'reveal' | 'move';
}

export interface PanelIntentCallbacks {
  onSelectTab(groupId: string, panelId: string): void;
  onCloseTab(groupId: string, panelId: string): void;
  onCloseTabs?(groupId: string, panelIds: readonly string[]): void;
  canBatchCloseTab?(tab: PanelTabModel): boolean;
  onCloseGroup(groupId: string): void;
  onMoveGroup?(
    source: string,
    target: string | null,
    edge: PanelDropEdge,
  ): void;
  onSplitGroup(groupId: string, direction: PanelSplitDirection): void;
  onMaximizeGroup(groupId: string, maximized: boolean): void;
  onCollapseGroup?(
    groupId: string,
    collapsed: boolean,
    options?: PanelExpandGroupOptions,
  ): void;
  onExpandGroupToTab?(groupId: string, panelId: string): void;
  onFocusGroup(groupId: string): void;
  onMovePanel(
    panelId: string,
    targetGroupId: string,
    edge: PanelDropEdge,
    targetIndex?: number,
  ): void;
  canDropPanel?(
    panelId: string,
    targetGroupId: string,
    edge: PanelDropEdge,
  ): boolean;
  onMovePanelToRootEdge?(panelId: string, edge: PanelRootDropEdge): void;
  canDropPanelAtRootEdge?(panelId: string, edge: PanelRootDropEdge): boolean;
  onReorderTab?(groupId: string, panelId: string, toIndex: number): void;
  onPopOutGroup?(groupId: string): void;
}

export function splitDirectionToGridDirection(
  direction: PanelSplitDirection,
): Direction {
  switch (direction) {
    case 'up':
      return Direction.Up;
    case 'down':
      return Direction.Down;
    case 'left':
      return Direction.Left;
    case 'right':
      return Direction.Right;
  }
}
