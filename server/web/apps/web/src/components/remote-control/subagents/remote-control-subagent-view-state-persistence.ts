/**
 * Browser-storage adapter for the Subagents panel's remembered view state
 * (D15).
 */
import {
  sanitizeSubagentViewStateSnapshot,
  type SubagentViewStatePersistence,
  type SubagentViewStateSnapshot,
} from '@canopy/ui-app/subagents';

/** The subset of `Storage` the adapter needs; injectable in tests. */
export interface RemoteControlSubagentViewStateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_KEY_PREFIX = 'canopy:portal:subagent-view-state:v1:';

/** Versioned storage key for one panel scope (the Portal worktree key). */
export function remoteControlSubagentViewStateStorageKey(
  scopeKey: string,
): string {
  return `${STORAGE_KEY_PREFIX}${scopeKey}`;
}

function browserStorage(): RemoteControlSubagentViewStateStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Creates an adapter over `storage`, or over `window.localStorage` (resolved
 * lazily, tolerating its absence or a throwing getter) when omitted.
 */
export function createRemoteControlSubagentViewStatePersistence(
  storage?: RemoteControlSubagentViewStateStorage | null,
): SubagentViewStatePersistence {
  const resolveStorage = (): RemoteControlSubagentViewStateStorage | null =>
    storage === undefined ? browserStorage() : storage;

  return {
    load: async (
      scopeKey: string,
    ): Promise<SubagentViewStateSnapshot | null> => {
      const activeStorage = resolveStorage();
      if (!activeStorage) return null;
      try {
        const raw = activeStorage.getItem(
          remoteControlSubagentViewStateStorageKey(scopeKey),
        );
        if (raw === null) return null;
        const parsed: unknown = JSON.parse(raw);
        return sanitizeSubagentViewStateSnapshot(parsed);
      } catch {
        return null;
      }
    },
    save: (scopeKey, snapshot): void => {
      const activeStorage = resolveStorage();
      if (!activeStorage) return;
      try {
        activeStorage.setItem(
          remoteControlSubagentViewStateStorageKey(scopeKey),
          JSON.stringify(snapshot),
        );
      } catch {
        // Browser storage is best-effort; blocked or full storage is harmless.
      }
    },
  };
}

/** Stable module-level adapter over browser storage, for the Portal panels. */
export const remoteControlSubagentViewStatePersistence: SubagentViewStatePersistence =
  createRemoteControlSubagentViewStatePersistence();
