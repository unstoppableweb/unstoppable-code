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
      } catch {}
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
    storage?.setItem(key, JSON.stringify(Object.fromEntries(lastSeen)));
  } catch {}
  return moves;
}
