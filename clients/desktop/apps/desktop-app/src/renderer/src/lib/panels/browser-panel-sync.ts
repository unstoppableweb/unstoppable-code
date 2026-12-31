import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import {
  findWorktreeKeyForBrowser,
  useBrowserStore,
} from '@/stores/browserStore';
import { isBrowserActivationPending } from './browser-panel-activation';
import { isRecoveryBrowserId } from './browser-panel-identity';

let installed = false;
let syncing = false;
let pendingSweep = false;
let unsubscribePanels: (() => void) | null = null;

let lastBrowserBindings = new Map<string, Set<string>>();

const destroyedByEvent = new Set<string>();

interface PendingBrowserDestruction {
  ownerKey: string;
  browserId: string;
  cancelWhenLayoutMissing: boolean;
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
}

const pendingDestructions = new Map<string, PendingBrowserDestruction>();
const DESTRUCTION_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

function destructionKey(ownerKey: string, browserId: string): string {
  return `${ownerKey}\0${browserId}`;
}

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

function collectBrowserBindingsByOwner(
  layouts: Record<string, WorktreePanelLayout>,
): Map<string, Set<string>> {
  const byOwner = new Map<string, Set<string>>();
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
    let bindings = byOwner.get(ownerKey);
    if (!bindings) {
      bindings = new Set<string>();
      byOwner.set(ownerKey, bindings);
    }
    for (const group of Object.values(layout.groups)) {
      for (const tab of group.tabs) {
        if (tab.kind !== 'browser') {
          continue;
        }
        const browserId = tab.instance?.browserId;
        if (browserId !== undefined && browserId.length > 0) {
          bindings.add(browserId);
        }
      }
    }
  }
  return byOwner;
}

function cancelPendingDestruction(record: PendingBrowserDestruction): void {
  if (record.timer !== null) {
    clearTimeout(record.timer);
  }
  pendingDestructions.delete(destructionKey(record.ownerKey, record.browserId));
}

function attemptBrowserDestruction(record: PendingBrowserDestruction): void {
  if (record.inFlight) {
    return;
  }
  const bindings = collectBrowserBindingsByOwner(
    usePanelLayoutStore.getState().layouts,
  );
  const current = bindings.get(record.ownerKey);
  if (
    (current === undefined && record.cancelWhenLayoutMissing) ||
    current?.has(record.browserId) === true ||
    destroyedByEvent.has(record.browserId) ||
    isRecoveryBrowserId(record.browserId)
  ) {
    cancelPendingDestruction(record);
    return;
  }
  if (isBrowserActivationPending(record.browserId)) {
    scheduleDestructionRetry(record);
    return;
  }

  const { projectId, worktreeId } = splitWorktreeKey(record.ownerKey);
  record.inFlight = true;
  record.timer = null;
  void useBrowserStore
    .getState()
    .destroyBrowser(projectId, worktreeId, record.browserId)
    .then(() => {
      cancelPendingDestruction(record);
    })
    .catch(() => {
      record.inFlight = false;
      record.attempt += 1;
      scheduleDestructionRetry(record);
    });
}

function scheduleDestructionRetry(record: PendingBrowserDestruction): void {
  if (record.timer !== null || record.inFlight) {
    return;
  }
  const delay =
    DESTRUCTION_RETRY_DELAYS_MS[
      Math.min(
        Math.max(record.attempt - 1, 0),
        DESTRUCTION_RETRY_DELAYS_MS.length - 1,
      )
    ];
  record.timer = setTimeout(() => {
    record.timer = null;
    attemptBrowserDestruction(record);
  }, delay);
}

function requestBrowserDestruction(
  ownerKey: string,
  browserId: string,
  cancelWhenLayoutMissing = true,
): void {
  const key = destructionKey(ownerKey, browserId);
  const existing = pendingDestructions.get(key);
  if (existing !== undefined) {
    existing.cancelWhenLayoutMissing =
      existing.cancelWhenLayoutMissing && cancelWhenLayoutMissing;
    attemptBrowserDestruction(existing);
    return;
  }
  const record: PendingBrowserDestruction = {
    ownerKey,
    browserId,
    cancelWhenLayoutMissing,
    attempt: 0,
    timer: null,
    inFlight: false,
  };
  pendingDestructions.set(key, record);
  attemptBrowserDestruction(record);
}

export function requestBrowserSessionDestruction(
  projectId: string,
  worktreeId: string,
  browserId: string,
): void {
  requestBrowserDestruction(`${projectId}/${worktreeId}`, browserId, false);
}

export async function discardOpenedBrowser(
  projectId: string,
  worktreeId: string,
  browserId: string,
): Promise<void> {
  try {
    await useBrowserStore
      .getState()
      .destroyBrowser(projectId, worktreeId, browserId);
  } catch {
    if (!closeBoundBrowserPanels(browserId)) {
      requestBrowserSessionDestruction(projectId, worktreeId, browserId);
    }
    return;
  }
  handleBrowserDestroyedEvent(browserId);
}

export interface BrowserPanelBinding {
  layoutKey: string;
  groupId: string;
  panelId: string;
}

export function findBrowserPanelBindings(
  browserId: string,
): BrowserPanelBinding[] {
  const bindings: BrowserPanelBinding[] = [];
  for (const [layoutKey, layout] of Object.entries(
    usePanelLayoutStore.getState().layouts,
  )) {
    for (const [groupId, group] of Object.entries(layout.groups)) {
      const tab = group.tabs.find(
        (candidate) =>
          candidate.kind === 'browser' &&
          candidate.instance?.browserId === browserId,
      );
      if (tab !== undefined) {
        bindings.push({ layoutKey, groupId, panelId: tab.panelId });
      }
    }
  }
  return bindings;
}

function closeBoundBrowserPanels(browserId: string): boolean {
  const bindings = findBrowserPanelBindings(browserId);
  keepingFocus(() => {
    for (const { layoutKey, groupId, panelId } of bindings) {
      usePanelLayoutStore.getState().closeTab(layoutKey, groupId, panelId, {
        keepMaximize: true,
      });
    }
  });
  return bindings.length > 0;
}

function keepingFocus(close: () => void): void {
  const focused =
    typeof document !== 'undefined' &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null;
  close();
  if (
    focused?.isConnected === true &&
    (document.activeElement === null ||
      document.activeElement === document.body)
  ) {
    focused.focus({ preventScroll: true });
  }
}

function runSweep(): void {
  syncing = true;
  try {
    const layouts = usePanelLayoutStore.getState().layouts;
    const bindingsNow = collectBrowserBindingsByOwner(layouts);

    for (const [ownerKey, previous] of Array.from(
      lastBrowserBindings.entries(),
    )) {
      const current = bindingsNow.get(ownerKey);
      if (current === undefined) {
        continue;
      }
      for (const browserId of Array.from(previous)) {
        if (current.has(browserId)) {
          continue;
        }
        if (isRecoveryBrowserId(browserId)) {
          continue;
        }
        if (isBrowserActivationPending(browserId)) {
          continue;
        }
        if (destroyedByEvent.delete(browserId)) {
          continue;
        }
        requestBrowserDestruction(ownerKey, browserId);
      }
    }

    lastBrowserBindings = bindingsNow;
  } finally {
    syncing = false;
  }
}

function scheduleSweep(): void {
  if (syncing || pendingSweep) {
    return;
  }
  pendingSweep = true;
  queueMicrotask((): void => {
    if (!pendingSweep) {
      return;
    }
    pendingSweep = false;
    runSweep();
  });
}

export function handleBrowserDestroyedEvent(browserId: string): void {
  for (const record of Array.from(pendingDestructions.values())) {
    if (record.browserId === browserId) {
      cancelPendingDestruction(record);
    }
  }
  const bindings = findBrowserPanelBindings(browserId);
  syncing = true;
  try {
    keepingFocus(() => {
      for (const { layoutKey, groupId, panelId } of bindings) {
        destroyedByEvent.add(browserId);
        usePanelLayoutStore.getState().closeTab(layoutKey, groupId, panelId, {
          keepMaximize: true,
        });
      }
    });
  } finally {
    syncing = false;
  }
  lastBrowserBindings = collectBrowserBindingsByOwner(
    usePanelLayoutStore.getState().layouts,
  );
  destroyedByEvent.delete(browserId);

  const state = useBrowserStore.getState();
  const worktreeKey = findWorktreeKeyForBrowser(state, browserId);
  if (worktreeKey !== null) {
    const { projectId, worktreeId } = splitWorktreeKey(worktreeKey);
    state.dropBrowserSession(projectId, worktreeId, browserId);
  }
}

export function initBrowserPanelSync(): void {
  if (installed) {
    return;
  }
  installed = true;

  lastBrowserBindings = collectBrowserBindingsByOwner(
    usePanelLayoutStore.getState().layouts,
  );

  let previousLayouts = usePanelLayoutStore.getState().layouts;
  unsubscribePanels = usePanelLayoutStore.subscribe((state) => {
    const layoutsChanged = state.layouts !== previousLayouts;
    previousLayouts = state.layouts;
    if (!syncing && layoutsChanged) {
      scheduleSweep();
    }
  });
}

export function resetBrowserPanelSyncForTests(): void {
  unsubscribePanels?.();
  unsubscribePanels = null;
  installed = false;
  syncing = false;
  pendingSweep = false;
  lastBrowserBindings = new Map();
  destroyedByEvent.clear();
  for (const record of Array.from(pendingDestructions.values())) {
    cancelPendingDestruction(record);
  }
  pendingDestructions.clear();
}
