import type { RemoteControlSelectionStorage } from './remote-control-selection-persistence';

/**
 * Persisted sidebar collapse state for the web portal, keyed per shell session
 * like the selected-target persistence: which workspace groups the user
 * collapsed, and whether the whole "Workspaces" section is collapsed. Desktop
 * persists per-workspace collapse in its sidebar index; the browser keeps its
 * own copy so a refresh restores the user's choice even for cloud-only
 * workspaces the paired desktop never sees, and so the state is right before
 * the first snapshot arrives.
 */
export interface PersistedWorkspaceCollapse {
  readonly workspaces: Readonly<Record<string, boolean>>;
  readonly section: boolean;
}

const KEY_PREFIX = 'canopy:portal:workspace-collapse:v1:';
const EMPTY: PersistedWorkspaceCollapse = { workspaces: {}, section: false };

function browserStorage(): RemoteControlSelectionStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function key(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPersistedWorkspaceCollapse(
  sessionId: string,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): PersistedWorkspaceCollapse {
  if (!storage) return EMPTY;
  try {
    const raw = storage.getItem(key(sessionId));
    if (!raw) return EMPTY;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return EMPTY;
    const workspaces: Record<string, boolean> = {};
    if (isRecord(parsed.workspaces)) {
      for (const [id, value] of Object.entries(parsed.workspaces)) {
        if (typeof value === 'boolean') workspaces[id] = value;
      }
    }
    return {
      workspaces,
      section: parsed.section === true,
    };
  } catch {
    return EMPTY;
  }
}

export function writePersistedWorkspaceCollapse(
  sessionId: string,
  state: PersistedWorkspaceCollapse,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(key(sessionId), JSON.stringify(state));
  } catch {
    // Quota / disabled-storage failures are non-fatal.
  }
}
