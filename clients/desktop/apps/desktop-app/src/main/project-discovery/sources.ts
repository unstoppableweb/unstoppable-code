import { AsyncLocalStorage } from 'node:async_hooks';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  type ChatStateSnapshot,
  type CoworkWorkEntriesFile,
  type SidebarItem,
  type WorkspaceIndexEntry,
  type WorktreeData,
  type WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import type { CanopyQueryOptions } from '@canopy/core-runtime';
import { runWithW5Caller } from '@canopy/desktop-shared/node/work-counters';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  readThroughDesktopW5Cache,
  W5_INDEX_REQUEST,
} from '../canopy-runtime/w5-read-cache-server';
import { readWorkEntriesFileStrict } from '../lib/cowork-work-entries';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { getWorkspaceIndexRepository } from '../lib/sidebar-items';
import { getSidebarItemsPreserveWorkspaceIds } from '../lib/sidebar-items-preservation';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { workspaceStorageUnavailable } from '../lib/workspace-storage-availability';
import { noteProjectInventoryCall } from '../observability/chat-wait-diagnostics';
import { DiscoveryError } from './errors';

export type LegacyReadAuthority = 'ok' | 'absent' | 'unreadable' | 'partial';

export interface LegacyAuthoritySnapshot {
  authority: LegacyReadAuthority;
  indexAuthority?: LegacyReadAuthority;
  ownerMalformed?: boolean;
}

export interface ProjectInventorySnapshot {
  items: SidebarItem[];
  authority: LegacyReadAuthority;
  indexAuthority: LegacyReadAuthority;
  ownerMalformed: boolean;
  unloadedIds: readonly string[];
}

export interface ProjectConfigSnapshot {
  config: WorkspaceConfigFile;
  authority: LegacyReadAuthority;
}

export interface ProjectIndexSnapshot {
  entry: WorkspaceIndexEntry | null;
  authority: LegacyReadAuthority;
}

export function readOptions(
  grant: CanopyCallerDescriptor['grants'][number],
): CanopyQueryOptions {
  return {
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'project-discovery-service',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: [grant],
    },
  };
}

function readAuthority(response: object): LegacyAuthoritySnapshot | null {
  if (!('legacyAuthority' in response)) return null;
  const raw = response.legacyAuthority;
  if (typeof raw !== 'object' || raw === null || !('authority' in raw))
    return null;
  const authority = raw.authority;
  if (
    authority !== 'ok' &&
    authority !== 'absent' &&
    authority !== 'unreadable' &&
    authority !== 'partial'
  ) {
    return null;
  }
  return {
    authority,
    ...('indexAuthority' in raw &&
    (raw.indexAuthority === 'ok' ||
      raw.indexAuthority === 'absent' ||
      raw.indexAuthority === 'unreadable' ||
      raw.indexAuthority === 'partial')
      ? { indexAuthority: raw.indexAuthority }
      : {}),
    ...('ownerMalformed' in raw && raw.ownerMalformed === true
      ? { ownerMalformed: true }
      : {}),
  };
}

function sourceReadFailed(message: string): DiscoveryError {
  return new DiscoveryError('execution_failed', message);
}

export async function readProjectIndexSnapshot(
  projectId: string,
): Promise<ProjectIndexSnapshot> {
  const index = await runWithW5Caller('background:project-discovery', () =>
    readThroughDesktopW5Cache(W5_INDEX_REQUEST, () =>
      getWorkspaceIndexRepository().read(),
    ),
  );
  if (index.authority === 'unreadable')
    throw workspaceStorageUnavailable(index.unserved);
  if (index.authority === 'partial') {
    throw sourceReadFailed('Project inventory could not be read.');
  }
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  return {
    entry:
      index.authority === 'absent'
        ? null
        : (index.entries.find((entry) => entry.id === workspaceId) ?? null),
    authority: index.authority,
  };
}

export async function readProjectInventory(): Promise<ProjectInventorySnapshot> {
  noteProjectInventoryCall();
  const response =
    await getActiveDesktopRuntime().queryWorkspaceListForLegacyIpc(
      {},
      readOptions('core.workspace.read'),
    );
  const authority = readAuthority(response);
  if (!authority) {
    throw sourceReadFailed('Project inventory could not be read.');
  }
  const indexAuthority = authority.indexAuthority ?? authority.authority;
  if (indexAuthority === 'unreadable') {
    throw workspaceStorageUnavailable();
  }
  if (
    indexAuthority !== 'absent' &&
    !Array.isArray(response.legacyResult.items)
  ) {
    throw sourceReadFailed('Project inventory could not be read.');
  }
  const items = indexAuthority === 'absent' ? [] : response.legacyResult.items;
  const loadedIds = new Set(items.map((item) => item.id));
  return {
    items,
    authority: authority.authority,
    indexAuthority,
    ownerMalformed: authority.ownerMalformed === true,
    unloadedIds:
      indexAuthority === 'absent'
        ? []
        : getSidebarItemsPreserveWorkspaceIds(response.legacyResult).filter(
            (id) => !loadedIds.has(id),
          ),
  };
}

export async function readProjectConfigSnapshot(
  projectId: string,
): Promise<ProjectConfigSnapshot> {
  const response =
    await getActiveDesktopRuntime().queryWorkspaceGetForLegacyIpc(
      { workspaceId: resolveCoworkWorkspaceId(projectId) },
      readOptions('core.workspace.read'),
    );
  const authority = readAuthority(response);
  if (
    !authority ||
    (authority.authority !== 'ok' && authority.authority !== 'absent') ||
    authority.ownerMalformed === true
  ) {
    throw sourceReadFailed('Project configuration could not be read.');
  }
  return { config: response.legacyResult, authority: authority.authority };
}

interface ProjectWorktreeReadMemo {
  open: boolean;
  readonly lists: Map<string, Promise<WorktreeData[]>>;
}

const projectWorktreeReadMemo =
  new AsyncLocalStorage<ProjectWorktreeReadMemo>();

export async function withProjectWorktreeReadMemo<T>(
  work: () => Promise<T>,
): Promise<T> {
  const memo: ProjectWorktreeReadMemo = { open: true, lists: new Map() };
  try {
    return await projectWorktreeReadMemo.run(memo, work);
  } finally {
    memo.open = false;
    memo.lists.clear();
  }
}

export async function readProjectWorktrees(
  projectId: string,
): Promise<WorktreeData[]> {
  const memo = projectWorktreeReadMemo.getStore();
  if (!memo?.open) return queryProjectWorktrees(projectId);
  return [...(await memoizedProjectWorktrees(memo, projectId))];
}

async function memoizedProjectWorktrees(
  memo: ProjectWorktreeReadMemo,
  projectId: string,
): Promise<WorktreeData[]> {
  const service = getWorkspaceContextService();
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const keyAt = (epoch: number): string => JSON.stringify([epoch, workspaceId]);
  const shared = memo.lists.get(keyAt(service.accountEpoch()));
  if (shared) return shared;
  const drainedFrom = service.accountEpoch();
  await service.whenIdle();
  const epoch = service.accountEpoch();
  if (!memo.open || epoch !== drainedFrom) {
    return queryProjectWorktrees(projectId);
  }
  const key = keyAt(epoch);
  const read = memo.lists.get(key) ?? queryProjectWorktrees(projectId);
  memo.lists.set(key, read);
  return read;
}

export async function readProjectWorktree(
  projectId: string,
  worktreeId: string,
): Promise<WorktreeData | undefined> {
  const findInList = async (): Promise<WorktreeData | undefined> =>
    (await readProjectWorktrees(projectId)).find(
      (candidate) => candidate.uuid === worktreeId,
    );
  if (projectWorktreeReadMemo.getStore()?.open) return findInList();
  const response = await getActiveDesktopRuntime()
    .queryWorktreeGetForLegacyIpc(
      {
        worktreeId,
        scope: { workspaceId: resolveCoworkWorkspaceId(projectId) },
      },
      readOptions('core.worktree.read'),
    )
    .catch(() => null);
  if (!response) return findInList();
  const authority = readAuthority(response)?.authority;
  if (authority === 'absent') return undefined;
  if (authority !== 'ok')
    throw sourceReadFailed('Project worktrees could not be read.');
  return response.legacyResult;
}

async function queryProjectWorktrees(
  projectId: string,
): Promise<WorktreeData[]> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const response = await getActiveDesktopRuntime().readWorktreeListForLegacy(
    workspaceId,
    readOptions('core.worktree.read'),
  );
  const authority = readAuthority(response);
  if (
    !authority ||
    (authority.authority !== 'ok' && authority.authority !== 'absent')
  ) {
    throw sourceReadFailed('Project worktrees could not be read.');
  }
  if (authority.authority === 'absent') return [];
  if (Array.isArray(response.legacyResult)) return response.legacyResult;
  throw sourceReadFailed('Project worktrees could not be read.');
}

export async function readProjectEntries(
  projectId: string,
): Promise<CoworkWorkEntriesFile> {
  return readWorkEntriesFileStrict(resolveCoworkWorkspaceId(projectId));
}

export async function readTaskSnapshot(
  projectId: string,
  taskId: string,
): Promise<ChatStateSnapshot> {
  const response = await getActiveDesktopRuntime().queryChatStateForLegacyIpc(
    {
      scope: {
        workspaceId: resolveCoworkWorkspaceId(projectId),
        worktreeId: taskId,
      },
    },
    readOptions('core.chat.read'),
  );
  const snapshot = response.legacyResult;
  if (snapshot.recoveryError !== undefined) {
    throw sourceReadFailed('Task runtime snapshot could not be read.');
  }
  if (
    snapshot.projectId !== resolveCoworkWorkspaceId(projectId) ||
    snapshot.worktreeId !== taskId
  ) {
    throw sourceReadFailed(
      'Task runtime snapshot did not match the requested task.',
    );
  }
  return snapshot;
}

export async function readCommittedTaskSnapshot(
  projectId: string,
  taskId: string,
): Promise<ChatStateSnapshot> {
  const scope = {
    projectId: resolveCoworkWorkspaceId(projectId),
    worktreeId: taskId,
  };
  const { readDaemonTurnSnapshot } =
    await import('../services/daemon-chat-turn-outcome');
  return readDaemonTurnSnapshot(scope);
}
