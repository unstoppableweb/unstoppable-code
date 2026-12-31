import { create } from 'zustand';
import {
  isPanelKind,
  makePanelAuxWindowFrameName,
  PANEL_LAYOUT_FILE_VERSION,
  type ISerializedPanelEntry,
  type ISerializedPanelNode,
  type SerializablePanelLayoutFile,
  type SerializedPoppedPanelWindow,
  type SerializedPoppedPanelWindowBounds,
  type SerializedPanelReturnTarget,
} from '@canopy/protocol';
import {
  collapseEdgeAxis,
  Direction,
  type PanelSplitDirection,
} from '@canopy/ui-shared/panels';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { worktreeNameForId } from '@/lib/worktreeNameForId';
import { canPanelKindPopOut } from '@/lib/panels/panel-capabilities';
import { schedulePanelGroupFocus } from '@/lib/panels/panel-focus';
import {
  makeAuxPanelLayoutKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';

const AUX_WINDOW_DEFAULT_WIDTH = 900;
const AUX_WINDOW_DEFAULT_HEIGHT = 600;

export type PanelAuxWindowStatus = 'open' | 'merging';

export interface PanelAuxWindowRecord {
  readonly auxWindowId: string;
  readonly worktreeKey: string;
  readonly layoutKey: string;
  readonly sourceGroupId: string;
  readonly returnTarget?: SerializedPanelReturnTarget;
  readonly childWindow: Window;
  readonly status: PanelAuxWindowStatus;
  readonly focusOnOpen: boolean;
}

export type PanelAuxWindowRestoreOutcome = 'opened' | 'merged-back' | 'skipped';

export interface PanelWindowsState {
  auxWindows: Record<string, PanelAuxWindowRecord>;

  popOutGroup(worktreeKey: string, groupId: string): string | null;
  popOutPanel(
    worktreeKey: string,
    groupId: string,
    panelId: string,
  ): string | null;
  restorePoppedWindow(
    worktreeKey: string,
    entry: SerializedPoppedPanelWindow,
  ): PanelAuxWindowRestoreOutcome;
  mergeBack(auxWindowId: string): void;
  handleChildWindowClosed(auxWindowId: string): void;
  disposeWorktreeAuxWindows(worktreeKey: string): void;
  focusAuxWindowForLayout(layoutKey: string): boolean;
}

export function getAuxWindowSourceLabel(
  worktreeKey: string,
  projects: readonly SidebarItem[],
): string {
  const separatorIndex = worktreeKey.indexOf('/');
  if (separatorIndex <= 0) {
    return worktreeKey;
  }
  const projectId = worktreeKey.slice(0, separatorIndex);
  const worktreeId = worktreeKey.slice(separatorIndex + 1);

  const project = projects.find((item) => item.id === projectId);
  const worktree =
    project && project.type !== 'cowork'
      ? project.worktrees.find((entry) => entry.uuid === worktreeId)
      : undefined;

  const worktreeLabel = worktree?.label?.trim();
  const userLabel =
    worktreeLabel !== undefined && worktreeLabel.length > 0
      ? worktreeLabel
      : undefined;
  const worktreeName =
    userLabel ??
    worktreeNameForId({
      projects,
      projectId,
      worktreeId,
      liveName: (row) => row.branchName ?? row.displayName,
    });

  return project ? `${project.name} · ${worktreeName}` : worktreeName;
}

function generateAuxWindowId(): string {
  const uuid =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `aux-${uuid}`;
}

function captureGroupReturnTarget(
  worktreeKey: string,
  groupId: string,
): SerializedPanelReturnTarget | undefined {
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  const view = layout?.leafViews.get(groupId);
  if (!layout || !view) {
    return undefined;
  }
  const candidates: readonly [Direction, PanelSplitDirection][] = [
    [Direction.Left, 'right'],
    [Direction.Right, 'left'],
    [Direction.Up, 'down'],
    [Direction.Down, 'up'],
  ];
  for (const [neighborDirection, returnDirection] of candidates) {
    try {
      const anchor = layout.grid
        .getNeighborViews(view, neighborDirection)
        .find((entry) => entry.id !== groupId);
      if (anchor !== undefined) {
        const viewSize = layout.grid.getViewSize(view);
        const splitAxis =
          returnDirection === 'left' || returnDirection === 'right'
            ? 'horizontal'
            : 'vertical';
        const collapsed = layout.groups[groupId]?.collapsed;
        const size =
          collapsed !== undefined &&
          collapseEdgeAxis(collapsed.edge) === splitAxis
            ? collapsed.expandedSize
            : splitAxis === 'horizontal'
              ? viewSize.width
              : viewSize.height;
        return {
          anchorGroupId: anchor.id,
          direction: returnDirection,
          ...(size > 0 ? { size } : {}),
        };
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function collectSerializedPanelEntries(
  node: ISerializedPanelNode,
  out: ISerializedPanelEntry[] = [],
): ISerializedPanelEntry[] {
  if (node.type === 'leaf') {
    out.push(...node.panels);
    return out;
  }
  for (const child of node.children) {
    collectSerializedPanelEntries(child, out);
  }
  return out;
}

function firstSerializedGroupId(node: ISerializedPanelNode): string | null {
  if (node.type === 'leaf') {
    return node.groupId;
  }
  for (const child of node.children) {
    const groupId = firstSerializedGroupId(child);
    if (groupId !== null) {
      return groupId;
    }
  }
  return null;
}

function boundsToWindowFeatures(
  bounds: SerializedPoppedPanelWindowBounds,
): string {
  const width = bounds.width > 0 ? bounds.width : AUX_WINDOW_DEFAULT_WIDTH;
  const height = bounds.height > 0 ? bounds.height : AUX_WINDOW_DEFAULT_HEIGHT;
  return `left=${Math.round(bounds.x)},top=${Math.round(bounds.y)},width=${Math.round(width)},height=${Math.round(height)}`;
}

export const usePanelWindowsStore = create<PanelWindowsState>((set, get) => {
  const runMergeBack = (auxWindowId: string): void => {
    const record = get().auxWindows[auxWindowId];
    if (!record || record.status === 'merging') {
      return;
    }
    set((state) => ({
      auxWindows: {
        ...state.auxWindows,
        [auxWindowId]: { ...record, status: 'merging' },
      },
    }));

    const layoutStore = usePanelLayoutStore.getState();
    if (
      layoutStore.adoptLayoutTabs(record.layoutKey, record.worktreeKey, {
        preferredGroupId: record.sourceGroupId,
        fallbackAnchorGroupId: record.returnTarget?.anchorGroupId,
        fallbackDirection: record.returnTarget?.direction,
        fallbackSize: record.returnTarget?.size,
      })
    ) {
      const mergedIntoGroupId =
        usePanelLayoutStore.getState().layouts[record.worktreeKey]
          ?.activeGroupId ?? null;
      if (mergedIntoGroupId !== null && typeof document !== 'undefined') {
        schedulePanelGroupFocus(document, mergedIntoGroupId);
      }
    } else {
      layoutStore.disposeLayout(record.layoutKey);
    }

    set((state) => {
      const auxWindows = { ...state.auxWindows };
      delete auxWindows[auxWindowId];
      return { auxWindows };
    });
  };

  return {
    auxWindows: {},

    popOutGroup: (worktreeKey, groupId): string | null => {
      const layoutStore = usePanelLayoutStore.getState();
      const layout = layoutStore.layouts[worktreeKey];
      const group = layout?.groups[groupId];
      if (!layout || !group || group.tabs.length === 0) {
        return null;
      }
      const poppable = group.tabs.every(
        (tab) => isPanelKind(tab.kind) && canPanelKindPopOut(tab.kind),
      );
      if (!poppable) {
        return null;
      }
      if (layout.leafViews.size < 2) {
        return null;
      }

      const auxWindowId = generateAuxWindowId();
      const layoutKey = makeAuxPanelLayoutKey(worktreeKey, auxWindowId);
      const returnTarget = captureGroupReturnTarget(worktreeKey, groupId);

      const childWindow = window.open(
        'about:blank',
        makePanelAuxWindowFrameName(auxWindowId),
        `width=${AUX_WINDOW_DEFAULT_WIDTH},height=${AUX_WINDOW_DEFAULT_HEIGHT}`,
      );
      if (!childWindow) {
        return null;
      }

      if (!layoutStore.extractGroupToLayout(worktreeKey, groupId, layoutKey)) {
        childWindow.close();
        return null;
      }

      set((state) => ({
        auxWindows: {
          ...state.auxWindows,
          [auxWindowId]: {
            auxWindowId,
            worktreeKey,
            layoutKey,
            sourceGroupId: groupId,
            ...(returnTarget !== undefined ? { returnTarget } : {}),
            childWindow,
            status: 'open',
            focusOnOpen: true,
          },
        },
      }));
      return auxWindowId;
    },

    popOutPanel: (worktreeKey, groupId, panelId): string | null => {
      const layoutStore = usePanelLayoutStore.getState();
      const tab = layoutStore.layouts[worktreeKey]?.groups[groupId]?.tabs.find(
        (entry) => entry.panelId === panelId,
      );
      if (!tab || !isPanelKind(tab.kind) || !canPanelKindPopOut(tab.kind)) {
        return null;
      }

      const auxWindowId = generateAuxWindowId();
      const layoutKey = makeAuxPanelLayoutKey(worktreeKey, auxWindowId);
      const childWindow = window.open(
        'about:blank',
        makePanelAuxWindowFrameName(auxWindowId),
        `width=${AUX_WINDOW_DEFAULT_WIDTH},height=${AUX_WINDOW_DEFAULT_HEIGHT}`,
      );
      if (!childWindow) {
        return null;
      }
      if (
        !layoutStore.extractPanelToLayout(
          worktreeKey,
          groupId,
          panelId,
          layoutKey,
        )
      ) {
        childWindow.close();
        return null;
      }
      set((state) => ({
        auxWindows: {
          ...state.auxWindows,
          [auxWindowId]: {
            auxWindowId,
            worktreeKey,
            layoutKey,
            sourceGroupId: groupId,
            childWindow,
            status: 'open',
            focusOnOpen: true,
          },
        },
      }));
      return auxWindowId;
    },

    restorePoppedWindow: (worktreeKey, entry): PanelAuxWindowRestoreOutcome => {
      const layoutStore = usePanelLayoutStore.getState();
      if (!layoutStore.layouts[worktreeKey]) {
        return 'skipped';
      }
      const auxWindowId = entry.windowId;
      const layoutKey = makeAuxPanelLayoutKey(worktreeKey, auxWindowId);
      if (
        get().auxWindows[auxWindowId] !== undefined ||
        layoutStore.layouts[layoutKey] !== undefined
      ) {
        return 'skipped';
      }

      const poppable = collectSerializedPanelEntries(entry.grid.root).every(
        (panel) => isPanelKind(panel.kind) && canPanelKindPopOut(panel.kind),
      );

      const childWindow = poppable
        ? window.open(
            'about:blank',
            makePanelAuxWindowFrameName(auxWindowId),
            boundsToWindowFeatures(entry.bounds),
          )
        : null;

      const activeGroupId =
        entry.activeGroupId ?? firstSerializedGroupId(entry.grid.root);
      if (activeGroupId === null) {
        childWindow?.close();
        return 'skipped';
      }
      const file: SerializablePanelLayoutFile = {
        version: PANEL_LAYOUT_FILE_VERSION,
        grid: entry.grid,
        activeGroupId,
        mostRecentActiveGroupIds: entry.mostRecentActiveGroupIds ?? [],
      };
      if (!layoutStore.restoreLayout(layoutKey, file)) {
        childWindow?.close();
        return 'skipped';
      }

      if (!childWindow) {
        if (
          !layoutStore.adoptLayoutTabs(layoutKey, worktreeKey, {
            preferredGroupId: entry.sourceGroupId,
            fallbackAnchorGroupId: entry.returnTarget?.anchorGroupId,
            fallbackDirection: entry.returnTarget?.direction,
            fallbackSize: entry.returnTarget?.size,
          })
        ) {
          layoutStore.disposeLayout(layoutKey);
          return 'skipped';
        }
        return 'merged-back';
      }

      set((state) => ({
        auxWindows: {
          ...state.auxWindows,
          [auxWindowId]: {
            auxWindowId,
            worktreeKey,
            layoutKey,
            sourceGroupId: entry.sourceGroupId,
            ...(entry.returnTarget !== undefined
              ? { returnTarget: entry.returnTarget }
              : {}),
            childWindow,
            status: 'open',
            focusOnOpen: false,
          },
        },
      }));
      return 'opened';
    },

    mergeBack: (auxWindowId): void => {
      runMergeBack(auxWindowId);
    },

    handleChildWindowClosed: (auxWindowId): void => {
      runMergeBack(auxWindowId);
    },

    focusAuxWindowForLayout: (layoutKey): boolean => {
      const record = Object.values(get().auxWindows).find(
        (candidate) => candidate.layoutKey === layoutKey,
      );
      if (record === undefined || record.status !== 'open') {
        return false;
      }
      try {
        if (record.childWindow.closed) {
          return false;
        }
        record.childWindow.focus();
        return true;
      } catch {
        return false;
      }
    },

    disposeWorktreeAuxWindows: (worktreeKey): void => {
      const records = Object.values(get().auxWindows).filter(
        (record) => record.worktreeKey === worktreeKey,
      );
      if (records.length === 0) {
        return;
      }

      const layoutStore = usePanelLayoutStore.getState();
      for (const record of records) {
        layoutStore.disposeLayout(record.layoutKey);
        try {
          if (!record.childWindow.closed) {
            record.childWindow.close();
          }
        } catch {}
      }

      set((state) => {
        const auxWindows = { ...state.auxWindows };
        for (const record of records) {
          delete auxWindows[record.auxWindowId];
        }
        return { auxWindows };
      });
    },
  };
});
