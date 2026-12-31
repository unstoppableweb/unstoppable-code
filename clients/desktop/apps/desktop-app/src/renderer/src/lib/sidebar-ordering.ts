import type {
  CoworkWorkEntryMeta,
  SidebarItem,
  SidebarSortMode,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  orderSidebarRows,
  toRecencyMs,
  orderWorkEntryRows as orderSharedWorkEntryRows,
  workEntryRecencyMs as sharedWorkEntryRecencyMs,
} from '@canopy/ui-app/sidebar';

export {
  canDragSidebarRow,
  DEFAULT_SIDEBAR_SORT_MODE,
  orderSidebarRows,
  resolveSidebarSortMode,
  toRecencyMs,
  type OrderSidebarRowsOptions,
} from '@canopy/ui-app/sidebar';

export function worktreeRecencyMs(worktree: WorktreeData): number | undefined {
  return toRecencyMs(worktree.lastTouchedAt) ?? toRecencyMs(worktree.createdAt);
}

export function workEntryRecencyMs(
  entry: CoworkWorkEntryMeta,
): number | undefined {
  return sharedWorkEntryRecencyMs(entry);
}

export function workspaceRecencyMs(
  item: SidebarItem,
  overrides?: ReadonlyMap<string, number>,
): number | undefined {
  const override = overrides?.get(item.id);
  if (item.type === 'cowork') {
    const persisted = toRecencyMs(item.lastActivityAt);
    if (persisted === undefined) return override;
    if (override === undefined) return persisted;
    return Math.max(persisted, override);
  }
  let latest: number | undefined;
  for (const worktree of item.worktrees) {
    const recency = worktreeRecencyMs(worktree);
    if (recency !== undefined && (latest === undefined || recency > latest)) {
      latest = recency;
    }
  }
  return latest;
}

export function orderSidebarWorkspaces(
  items: readonly SidebarItem[],
  mode: SidebarSortMode | undefined,
  recencyOverrides?: ReadonlyMap<string, number>,
): SidebarItem[] {
  return orderSidebarRows(items, {
    mode,
    isPinned: (item) => item.pinned === true,
    recencyMs: (item) => workspaceRecencyMs(item, recencyOverrides),
  });
}

export function orderWorkEntryRows(
  entries: readonly CoworkWorkEntryMeta[],
  mode: SidebarSortMode | undefined,
): CoworkWorkEntryMeta[] {
  return orderSharedWorkEntryRows(entries, mode);
}
