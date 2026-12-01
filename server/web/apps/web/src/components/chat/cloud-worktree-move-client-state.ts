/**
 * Browser state of a cloud worktree an Add repository combine moved to
 * another project. Browser-safe.
 *
 * Nothing carries over, by design: the worktree lands fresh in its new
 * project. Once the client learns the move (this page's listing, or the last
 * listing this browser recorded, after a reload), the state it kept under
 * the OLD project's keys is discarded: saved and live panel layouts, the
 * grid file pane's selection, the Activity rail's collapse marker, the
 * selected chat tab, and a persisted target naming the worktree there. The
 * caller discards its terminal history and records too.
 *
 * Held follow-ups (unsent user messages) are the exception: dropping them
 * loses what the user wrote, so they are re-targeted to the new project.
 * Chat-keyed state (drafts, outbox, leases, transcript caches) is unaffected.
 */

import { usePanelLayoutStore } from '@canopy/ui-app/panel-layout-store';
import { listHeldFollowUps, saveHeldFollowUp } from './held-follow-up-store';
import {
  remoteControlActivityAutoCollapseStorageKey,
  remoteControlPanelLayoutStorageKey,
  remoteControlPanelWorktreeKey,
  writeRemoteControlActivityAutoCollapse,
} from '../remote-control/panels/panel-layout-persistence';
import {
  browserStorage,
  remoteControlSelectedChatStorageKey,
  remoteControlTargetStorageKey,
  readPersistedRemoteControlTarget,
  type RemoteControlSelectionStorage,
} from '../remote-control/remote-control-selection-persistence';
import { setWorktreeCodeSelection } from '@/lib/remote-control/worktree-code-selections';

export interface CloudWorktreeMoveClientScope {
  readonly accountKey: string;
  /** The portal session the layout and selection keys are scoped by. */
  readonly sessionId: string;
  readonly worktreeLocalId: string;
  readonly fromWorkspaceLocalId: string;
  readonly toWorkspaceLocalId: string;
}

export function discardMovedCloudWorktreeClientState(
  scope: CloudWorktreeMoveClientScope,
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): void {
  const {
    accountKey,
    sessionId,
    worktreeLocalId,
    fromWorkspaceLocalId,
    toWorkspaceLocalId,
  } = scope;
  if (fromWorkspaceLocalId === toWorkspaceLocalId) return;
  const from = {
    sessionId,
    workspaceLocalId: fromWorkspaceLocalId,
    worktreeLocalId,
  };
  const fromKey = remoteControlPanelWorktreeKey(from);
  usePanelLayoutStore.getState().disposeLayout(fromKey);
  setWorktreeCodeSelection(fromKey, null);
  // Clears the in-memory mirror even when storage refuses the removal.
  writeRemoteControlActivityAutoCollapse(from, 'none', storage);
  if (storage !== null) {
    const target = readPersistedRemoteControlTarget(sessionId, storage);
    const stale = [
      remoteControlPanelLayoutStorageKey(from),
      remoteControlActivityAutoCollapseStorageKey(from),
      remoteControlSelectedChatStorageKey(
        sessionId,
        fromWorkspaceLocalId,
        worktreeLocalId,
      ),
      ...(target?.kind === 'worktree' &&
      target.workspaceLocalId === fromWorkspaceLocalId &&
      target.worktreeLocalId === worktreeLocalId
        ? [remoteControlTargetStorageKey(sessionId)]
        : []),
    ];
    for (const key of stale) {
      try {
        storage.removeItem(key);
      } catch {
        // Best effort: nothing reads the old project's keys for it again.
      }
    }
  }
  for (const row of listHeldFollowUps(accountKey)) {
    if (
      row.payload.worktreeId === worktreeLocalId &&
      row.payload.projectId === fromWorkspaceLocalId
    ) {
      saveHeldFollowUp({
        ...row,
        payload: { ...row.payload, projectId: toWorkspaceLocalId },
      });
    }
  }
}

export interface CloudWorktreeMove {
  readonly worktreeLocalId: string;
  readonly fromWorkspaceLocalId: string;
  readonly toWorkspaceLocalId: string;
}

const LAST_SEEN_KEY_PREFIX = 'canopy:cloud:worktree-projects:v1:';

function readLastSeen(
  storage: RemoteControlSelectionStorage | null,
  key: string,
): Map<string, string> {
  try {
    const raw = storage?.getItem(key);
    const parsed: unknown = raw == null ? null : JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return new Map();
    return new Map(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return new Map();
  }
}

/**
 * The worktrees `rows` lists in another project than last seen: in this
 * page's previous listing (`previous`), else in the last listing any page of
 * this browser recorded, which is how a reload or another tab still learns a
 * move a combine finished meanwhile. Records `rows` as last seen.
 */
export function movedCloudWorktrees(
  scope: { readonly accountKey: string; readonly sessionId: string },
  previous: ReadonlyMap<string, string> | null,
  rows: readonly {
    readonly localId: string;
    readonly workspaceLocalId: string;
  }[],
  storage: RemoteControlSelectionStorage | null = browserStorage(),
): CloudWorktreeMove[] {
  const key = `${LAST_SEEN_KEY_PREFIX}${scope.accountKey}:${scope.sessionId}`;
  const lastSeen = readLastSeen(storage, key);
  const moves: CloudWorktreeMove[] = [];
  for (const row of rows) {
    const from = previous?.get(row.localId) ?? lastSeen.get(row.localId);
    if (from !== undefined && from !== row.workspaceLocalId) {
      moves.push({
        worktreeLocalId: row.localId,
        fromWorkspaceLocalId: from,
        toWorkspaceLocalId: row.workspaceLocalId,
      });
    }
    lastSeen.set(row.localId, row.workspaceLocalId);
  }
  try {
    // shortcut: never pruned (a listing may be one context of several), a
    // few dozen bytes per worktree ever listed; prune by age if it grows.
    storage?.setItem(key, JSON.stringify(Object.fromEntries(lastSeen)));
  } catch {
    // Best effort: without it only an in-page move is followed.
  }
  return moves;
}
