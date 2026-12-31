import type { RemoteControlSidebarTarget } from './remote-control-target-types';

export interface RemoteControlSelectionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const TARGET_KEY_PREFIX = 'canopy:portal:selected-target:v1:';
const CHAT_KEY_PREFIX = 'canopy:portal:selected-chat:v1:';

export function browserStorage(): RemoteControlSelectionStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function remoteControlTargetStorageKey(sessionId: string): string {
  return `${TARGET_KEY_PREFIX}${sessionId}`;
}

export function remoteControlSelectedChatStorageKey(
  sessionId: string,
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  return `${CHAT_KEY_PREFIX}${sessionId}:${workspaceLocalId}:${worktreeLocalId}`;
}

export function parsePersistedRemoteControlTarget(
  raw: string,
): RemoteControlSidebarTarget | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(decoded)) return null;

  const kind = decoded.kind;
  if (kind === 'worktree') {
    const workspaceLocalId = readString(decoded, 'workspaceLocalId');
    const worktreeLocalId = readString(decoded, 'worktreeLocalId');
    if (workspaceLocalId && worktreeLocalId) {
      return { kind: 'worktree', workspaceLocalId, worktreeLocalId };
    }
    return null;
  }
  if (kind === 'workspace') {
    const workspaceLocalId = readString(decoded, 'workspaceLocalId');
    if (workspaceLocalId) {
      return { kind: 'workspace', workspaceLocalId };
    }
    return null;
  }
  if (kind === 'standalone-chat') {
    const standaloneChatId = readString(decoded, 'standaloneChatId');
    if (standaloneChatId) {
      return { kind: 'standalone-chat', standaloneChatId };
    }
    return null;
  }
  return null;
}

export function writePersistedRemoteControlTarget(
  sessionId: string,
  target: RemoteControlSidebarTarget,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): void {
  if (!storage) return;
  if (target.kind === 'empty') return;
  try {
    storage.setItem(
      remoteControlTargetStorageKey(sessionId),
      JSON.stringify(target),
    );
  } catch {}
}

export function readPersistedRemoteControlTarget(
  sessionId: string,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): RemoteControlSidebarTarget | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(remoteControlTargetStorageKey(sessionId));
  } catch {
    return null;
  }
  if (!raw) return null;
  return parsePersistedRemoteControlTarget(raw);
}

export function writePersistedRemoteControlChatId(
  sessionId: string,
  workspaceLocalId: string,
  worktreeLocalId: string,
  chatId: string,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): void {
  if (!storage) return;
  if (!chatId) return;
  try {
    storage.setItem(
      remoteControlSelectedChatStorageKey(
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
      ),
      chatId,
    );
  } catch {}
}

export function readPersistedRemoteControlChatId(
  sessionId: string,
  workspaceLocalId: string,
  worktreeLocalId: string,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): string | null {
  if (!storage) return null;
  try {
    const value = storage.getItem(
      remoteControlSelectedChatStorageKey(
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
      ),
    );
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}
