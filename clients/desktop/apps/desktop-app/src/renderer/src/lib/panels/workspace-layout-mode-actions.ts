import type { WorkspaceLayoutMode } from '@canopy/desktop-shared/types';
import {
  setPanelLayoutFixedTopology,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import {
  getWorkspaceLayoutMode,
  useWorkspaceLayoutModeStore,
} from '@/stores/workspaceLayoutModeStore';
import {
  hideOptionalMinimalRegions,
  planMinimalLayout,
} from './minimal-layout';
import {
  minimalSidePanelOptions,
  usesSimplifiedMinimalDefaults,
} from './minimal-layout-defaults';
import { DEFAULT_TERMINAL_GROUP_ID } from './panel-group-ids';

const pendingTransitions = new Set<string>();

export function isWorkspaceLayoutModeTransitionPending(
  worktreeKey: string,
): boolean {
  return pendingTransitions.has(worktreeKey);
}

export async function setWorkspacePanelLayoutMode(
  worktreeKey: string,
  mode: WorkspaceLayoutMode,
): Promise<boolean> {
  if (getWorkspaceLayoutMode(worktreeKey) === mode) return true;
  pendingTransitions.add(worktreeKey);
  try {
    return await runTransition(worktreeKey, mode, () =>
      useWorkspaceLayoutModeStore.getState().save(worktreeKey, mode),
    );
  } finally {
    pendingTransitions.delete(worktreeKey);
  }
}

async function runTransition(
  worktreeKey: string,
  mode: WorkspaceLayoutMode,
  commit: () => Promise<void>,
): Promise<boolean> {
  if (mode === 'advanced') {
    try {
      await commit();
      return true;
    } catch {
      return false;
    }
  }

  const store = usePanelLayoutStore.getState();
  const current = store.serializeLayout(worktreeKey);
  if (current === null) return false;
  const auxiliarySnapshots = Object.values(
    usePanelWindowsStore.getState().auxWindows,
  )
    .filter((record) => record.worktreeKey === worktreeKey)
    .map((record) => ({
      record,
      layout: store.serializeLayout(record.layoutKey),
    }))
    .filter(
      (
        entry,
      ): entry is typeof entry & {
        layout: NonNullable<typeof entry.layout>;
      } => entry.layout !== null,
    );
  const plan = planMinimalLayout(
    current,
    auxiliarySnapshots.map(({ layout, record }) => ({
      layout,
      sourceWasBottom:
        record.sourceGroupId === DEFAULT_TERMINAL_GROUP_ID ||
        record.returnTarget?.direction === 'down',
    })),
    minimalSidePanelOptions(worktreeKey),
  );

  setPanelLayoutFixedTopology(worktreeKey, true);
  try {
    for (const { record } of auxiliarySnapshots) {
      if (
        !store.adoptLayoutTabs(record.layoutKey, worktreeKey, {
          preferredGroupId: record.sourceGroupId,
          fallbackAnchorGroupId: record.returnTarget?.anchorGroupId,
          fallbackDirection: record.returnTarget?.direction,
          fallbackSize: record.returnTarget?.size,
        })
      ) {
        throw new Error('auxiliary adoption failed');
      }
    }
    const target = usesSimplifiedMinimalDefaults(worktreeKey)
      ? hideOptionalMinimalRegions(plan.layout)
      : plan.layout;
    if (!store.restoreLayout(worktreeKey, target)) {
      throw new Error('layout apply failed');
    }
    await commit();
    usePanelWindowsStore.getState().disposeWorktreeAuxWindows(worktreeKey);
    return true;
  } catch {
    store.restoreLayout(worktreeKey, current);
    for (const { record, layout } of auxiliarySnapshots) {
      store.restoreLayout(record.layoutKey, layout);
    }
    setPanelLayoutFixedTopology(worktreeKey, false);
    return false;
  }
}
