import { DIRECT_TAB_HEARTBEAT_MS } from './client';

export const DIRECT_HIDDEN_DISCONNECT_MS = 5 * 60_000;
export const DIRECT_TAB_STALE_MS = 3 * DIRECT_TAB_HEARTBEAT_MS;
export const DIRECT_HIDDEN_TAB_STALE_MS = 3 * 60_000;

export interface TabPresenceOptions {
  onSuspend(): void;
  onResume(): void;
  onStale(tabId: string): void;
  now?: () => number;
  hiddenDisconnectMs?: number;
  staleMs?: number;
}

export interface TabPresence {
  add(tabId: string, visible: boolean): void;
  heartbeat(tabId: string): void;
  setVisible(tabId: string, visible: boolean): void;
  remove(tabId: string): void;
  isSuspended(): boolean;
  dispose(): void;
}

export function createTabPresence(options: TabPresenceOptions): TabPresence {
  const now = options.now ?? Date.now;
  const hiddenDisconnectMs =
    options.hiddenDisconnectMs ?? DIRECT_HIDDEN_DISCONNECT_MS;
  const staleMs = options.staleMs ?? DIRECT_TAB_STALE_MS;
  const hiddenStaleMs = options.staleMs ?? DIRECT_HIDDEN_TAB_STALE_MS;
  const tabs = new Map<string, { visible: boolean; seenAt: number }>();
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  let suspended = false;

  function anyVisible(): boolean {
    for (const tab of tabs.values()) if (tab.visible) return true;
    return false;
  }

  function reconcile(): void {
    if (anyVisible()) {
      if (hiddenTimer) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
      if (suspended) {
        suspended = false;
        options.onResume();
      }
      return;
    }
    if (suspended || hiddenTimer) return;
    hiddenTimer = setTimeout(() => {
      hiddenTimer = null;
      if (anyVisible()) return;
      suspended = true;
      options.onSuspend();
    }, hiddenDisconnectMs);
  }

  const sweep = setInterval(
    () => {
      const at = now();
      for (const [tabId, tab] of [...tabs]) {
        const cutoff = tab.visible ? staleMs : Math.max(staleMs, hiddenStaleMs);
        if (tab.seenAt >= at - cutoff) continue;
        tabs.delete(tabId);
        options.onStale(tabId);
      }
      reconcile();
    },
    Math.min(DIRECT_TAB_HEARTBEAT_MS, staleMs),
  );

  return {
    add(tabId, visible) {
      tabs.set(tabId, { visible, seenAt: now() });
      reconcile();
    },
    heartbeat(tabId) {
      const tab = tabs.get(tabId);
      if (tab) tab.seenAt = now();
    },
    setVisible(tabId, visible) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.visible = visible;
      tab.seenAt = now();
      reconcile();
    },
    remove(tabId) {
      tabs.delete(tabId);
      reconcile();
    },
    isSuspended: () => suspended,
    dispose() {
      clearInterval(sweep);
      if (hiddenTimer) clearTimeout(hiddenTimer);
    },
  };
}
