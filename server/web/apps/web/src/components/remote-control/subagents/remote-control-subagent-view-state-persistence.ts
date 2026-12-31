import {
  sanitizeSubagentViewStateSnapshot,
  type SubagentsViewMode,
  type SubagentViewStatePersistence,
  type SubagentViewStateSnapshot,
} from '@canopy/ui-app/subagents';

export interface RemoteControlSubagentViewStateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_KEY_PREFIX = 'canopy:portal:subagent-view-state:v1:';

export function remoteControlSubagentViewStateStorageKey(
  scopeKey: string,
): string {
  return `${STORAGE_KEY_PREFIX}${scopeKey}`;
}

export function remoteControlSubagentViewChoiceStorageKey(
  scopeKey: string,
): string {
  return `${remoteControlSubagentViewStateStorageKey(scopeKey)}:view-choice`;
}

function browserStorage(): RemoteControlSubagentViewStateStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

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
      } catch {}
    },
    loadViewChoice: async (scopeKey: string): Promise<unknown> => {
      const activeStorage = resolveStorage();
      if (!activeStorage) return null;
      try {
        const raw = activeStorage.getItem(
          remoteControlSubagentViewChoiceStorageKey(scopeKey),
        );
        if (raw === null) return null;
        const parsed: unknown = JSON.parse(raw);
        return parsed;
      } catch {
        return null;
      }
    },
    saveViewChoice: (scopeKey: string, view: SubagentsViewMode): void => {
      const activeStorage = resolveStorage();
      if (!activeStorage) return;
      try {
        activeStorage.setItem(
          remoteControlSubagentViewChoiceStorageKey(scopeKey),
          JSON.stringify({ version: 1, view }),
        );
      } catch {}
    },
  };
}

export const remoteControlSubagentViewStatePersistence: SubagentViewStatePersistence =
  createRemoteControlSubagentViewStatePersistence();
