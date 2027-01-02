import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import {
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { usePanelWindowsStore } from '@/stores/panelWindowsStore';
import { getChatPanelSyncOwnerKeys } from './chat-panel-sync';
import {
  collectPlanPanelBindings,
  isPlanPanelScope,
  planPanelTitleFor,
  type PlanPanelBinding,
} from './plan-panel-identity';

let installed = false;
let syncing = false;
let pendingSweep = false;
let unsubscribers: Array<() => void> = [];

const inventoryRequests = new Set<string>();

function splitWorktreeKey(worktreeKey: string): {
  projectId: string;
  worktreeId: string;
} {
  const separator = worktreeKey.indexOf('/');
  return {
    projectId: worktreeKey.slice(0, separator),
    worktreeId: worktreeKey.slice(separator + 1),
  };
}

function collectOwnerKeys(): Set<string> {
  const owners = new Set(getChatPanelSyncOwnerKeys());
  for (const record of Object.values(
    usePanelWindowsStore.getState().auxWindows,
  )) {
    owners.add(record.worktreeKey);
  }
  return owners;
}

function requestInventory(ownerKey: string): void {
  if (inventoryRequests.has(ownerKey)) return;
  inventoryRequests.add(ownerKey);
  const { projectId, worktreeId } = splitWorktreeKey(ownerKey);
  void useActivityStore
    .getState()
    .loadTrackedPlans(projectId, worktreeId)
    .catch(() => {
      inventoryRequests.delete(ownerKey);
    });
}

function reconcileBinding(
  ownerKey: string,
  binding: PlanPanelBinding,
  plan: TrackedPlanData | undefined,
): void {
  const store = usePanelLayoutStore.getState();
  if (plan === undefined) {
    store.closeTab(binding.layoutKey, binding.groupId, binding.panelId);
    return;
  }
  const title = planPanelTitleFor(binding.kind, plan);
  if (binding.title !== title) {
    store.updateTabInstanceTitle(ownerKey, binding.panelId, title);
  }
}

function reconcileOwner(
  ownerKey: string,
  layouts: Readonly<Record<string, WorktreePanelLayout>>,
): void {
  if (layouts[ownerKey] === undefined) return;
  if (!isPlanPanelScope(splitWorktreeKey(ownerKey).projectId)) return;
  const bindings = collectPlanPanelBindings(layouts, ownerKey);
  if (bindings.length === 0) return;
  const activity = useActivityStore.getState();
  if (activity.trackedPlanInventoryLoaded[ownerKey] !== true) {
    requestInventory(ownerKey);
    return;
  }
  inventoryRequests.delete(ownerKey);
  const plans = new Map(
    (activity.trackedPlans[ownerKey] ?? []).map((plan) => [plan.id, plan]),
  );
  for (const binding of bindings) {
    reconcileBinding(ownerKey, binding, plans.get(binding.planId));
  }
}

function runSweep(): void {
  syncing = true;
  try {
    for (const ownerKey of Array.from(collectOwnerKeys())) {
      reconcileOwner(ownerKey, usePanelLayoutStore.getState().layouts);
    }
  } finally {
    syncing = false;
  }
}

function scheduleSweep(): void {
  if (syncing || pendingSweep) return;
  pendingSweep = true;
  queueMicrotask((): void => {
    if (!pendingSweep) return;
    pendingSweep = false;
    runSweep();
  });
}

function watch<TState, TValue>(
  store: {
    getState: () => TState;
    subscribe: (listener: (state: TState) => void) => () => void;
  },
  select: (state: TState) => TValue,
): () => void {
  let previous = select(store.getState());
  return store.subscribe((state) => {
    const next = select(state);
    const changed = next !== previous;
    previous = next;
    if (changed && !syncing) scheduleSweep();
  });
}

export function initPlanPanelSync(): void {
  if (installed) return;
  installed = true;
  unsubscribers = [
    watch(usePanelLayoutStore, (state) => state.layouts),
    watch(useActivityStore, (state) => state.trackedPlans),
    watch(useActivityStore, (state) => state.trackedPlanInventoryLoaded),
    watch(useChatStore, (state) => state.selectedWorktree),
    watch(usePanelWindowsStore, (state) => state.auxWindows),
  ];
  scheduleSweep();
}

export function resetPlanPanelSyncForTests(): void {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  installed = false;
  syncing = false;
  pendingSweep = false;
  inventoryRequests.clear();
}
