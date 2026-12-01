/**
 * Client-side persistence for the portal's *specific* selection so a page
 * reload restores the exact worktree/standalone-chat (and, cheaply, the chat
 * tab within a worktree) the user was last on — not just the view scope.
 *
 * CAN-1225: the server session only persists the view *scope* (`viewMode`,
 * `worktrees` vs `standalone-chats`), never the selected worktree localId. So
 * on reload `resolveInitialRemoteControlTarget` restored the correct scope but then
 * fell back to the default (first) worktree. This module layers the specific
 * selection on top using `localStorage`, keyed by the paired portal session id
 * (stable across reload) so nothing leaks between sessions.
 *
 * Everything here is best-effort and defensive: storage access is wrapped in
 * `try/catch` (private-mode / sandboxed iframes can throw), reads validate the
 * decoded shape before trusting it, and a missing/stale value simply yields
 * `null` so callers fall back to the existing default behavior. The storage is
 * injectable so the node-environment unit tests can exercise the read/write
 * round trip without a DOM.
 */
import type { RemoteControlSidebarTarget } from './remote-control-target-types';

/**
 * The minimal `localStorage` surface this module needs. `window.localStorage`
 * (a `Storage`) is structurally assignable to it, and unit tests can pass a
 * small in-memory implementation — avoiding a jsdom dependency or the awkward
 * `Storage` index-signature when constructing a fake.
 */
export interface RemoteControlSelectionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const TARGET_KEY_PREFIX = 'canopy:portal:selected-target:v1:';
const CHAT_KEY_PREFIX = 'canopy:portal:selected-chat:v1:';

/**
 * Resolve the real browser storage, or `null` when unavailable (SSR, private
 * mode, disabled storage). Used as the default argument for the read/write
 * helpers; tests override it with an in-memory storage.
 */
export function browserStorage(): RemoteControlSelectionStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    // Accessing localStorage can throw in sandboxed iframes / hardened privacy
    // modes. Selection restore is a nicety, so degrade silently.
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

/** The persisted sidebar target's key for a session. */
export function remoteControlTargetStorageKey(sessionId: string): string {
  return `${TARGET_KEY_PREFIX}${sessionId}`;
}

/** The selected chat tab's key for one worktree of a session. */
export function remoteControlSelectedChatStorageKey(
  sessionId: string,
  workspaceLocalId: string,
  worktreeLocalId: string,
): string {
  // worktree localIds are only unique *within* a workspace (e.g. every demo
  // workspace has a `demo-main`), so the workspace id must be part of the key.
  return `${CHAT_KEY_PREFIX}${sessionId}:${workspaceLocalId}:${worktreeLocalId}`;
}

/**
 * Decode a persisted target string back into a validated
 * {@link RemoteControlSidebarTarget}. Returns `null` for malformed JSON, an
 * unexpected shape, or the `empty` kind (which carries no selection worth
 * restoring). Pure and DOM-free so the validation is unit-testable directly.
 */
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
  // `empty` and any unknown kind carry no restorable selection.
  return null;
}

/**
 * Persist the user's current sidebar selection for this session. The `empty`
 * target is intentionally not written (there is nothing to restore) and never
 * clears an existing value, so a transient empty state during hydration cannot
 * wipe a good selection.
 */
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
  } catch {
    // Quota / disabled-storage failures are non-fatal.
  }
}

/**
 * Read the persisted sidebar selection for this session, or `null` when absent
 * or malformed. Callers still verify the target is present in the current
 * state (via `isTargetAvailable`) before honoring it, so a stale/deleted
 * worktree degrades to the default target.
 */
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

/**
 * Persist the selected chat-tab id for a specific worktree within this
 * session. Cheap companion to the target restore: on reload the worktree
 * chat view starts with no selection and reads this to land on the same tab
 * instead of the desktop-active/first tab.
 */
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
  } catch {
    // Non-fatal — the chat view falls back to its default tab selection.
  }
}

/**
 * Read the persisted chat-tab id for a worktree, or `null` when absent. The
 * caller verifies the id still matches a known chat summary before using it,
 * so a stale/closed chat falls back to the default tab selection.
 */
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
