import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import {
  listPipelinePanelUiKeysForOwner,
  pipelinePanelUiKey,
  releasePipelinePanelUi,
} from '@/stores/pipelinePanelUiStore';

let installed = false;
let syncing = false;
let pendingSweep = false;
let unsubscribePanels: (() => void) | null = null;

let lastPipelinePanels = new Map<string, Set<string>>();

function collectPipelinePanelsByOwner(
  layouts: Record<string, WorktreePanelLayout>,
): Map<string, Set<string>> {
  const byOwner = new Map<string, Set<string>>();
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
    let panels = byOwner.get(ownerKey);
    if (!panels) {
      panels = new Set<string>();
      byOwner.set(ownerKey, panels);
    }
    for (const group of Object.values(layout.groups)) {
      for (const tab of group.tabs) {
        if (tab.kind === 'pipeline-execution') panels.add(tab.panelId);
      }
    }
  }
  return byOwner;
}

function runSweep(): void {
  syncing = true;
  try {
    const now = collectPipelinePanelsByOwner(
      usePanelLayoutStore.getState().layouts,
    );
    for (const [ownerKey, previous] of Array.from(
      lastPipelinePanels.entries(),
    )) {
      const current = now.get(ownerKey);
      if (current === undefined) continue;
      for (const panelId of Array.from(previous)) {
        if (!current.has(panelId)) {
          releasePipelinePanelUi(pipelinePanelUiKey(ownerKey, panelId));
        }
      }
    }
    lastPipelinePanels = now;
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

export function releaseOmittedPipelinePanelUi(ownerKey: string): void {
  const hosted = collectPipelinePanelsByOwner(
    usePanelLayoutStore.getState().layouts,
  ).get(ownerKey);
  if (hosted === undefined) return;
  const prefix = `${ownerKey}::`;
  for (const key of listPipelinePanelUiKeysForOwner(ownerKey)) {
    if (!hosted.has(key.slice(prefix.length))) releasePipelinePanelUi(key);
  }
}

export function initPipelinePanelSync(): void {
  if (installed) return;
  installed = true;
  lastPipelinePanels = collectPipelinePanelsByOwner(
    usePanelLayoutStore.getState().layouts,
  );
  let previousLayouts = usePanelLayoutStore.getState().layouts;
  unsubscribePanels = usePanelLayoutStore.subscribe((state) => {
    const layoutsChanged = state.layouts !== previousLayouts;
    previousLayouts = state.layouts;
    if (!syncing && layoutsChanged) scheduleSweep();
  });
}

export function resetPipelinePanelSyncForTests(): void {
  unsubscribePanels?.();
  unsubscribePanels = null;
  installed = false;
  syncing = false;
  pendingSweep = false;
  lastPipelinePanels = new Map();
}
