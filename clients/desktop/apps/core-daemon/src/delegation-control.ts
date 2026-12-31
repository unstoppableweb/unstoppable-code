import { readFileSync, statSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  listFilesystemScopeRoots,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { readDesktopPreferencesRecord } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';
import {
  createCoreDelegationControlModules,
  type CoreDelegationControlModuleOptions,
  type CoreDelegationControlModules,
  type CoreDelegationLocalRuntime,
} from '@canopy/core-runtime/node/agent/delegation-control';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  MANAGED_DELEGATION_GRANTS,
  WORKER_AGENT_SUBAGENT_CONTROL_GRANTS,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';

export const CORE_MANAGED_DELEGATION_CONTROL_CALLER_GRANTS = [
  MANAGED_DELEGATION_GRANTS.control,
  WORKER_AGENT_SUBAGENT_CONTROL_GRANTS.interact,
] as const;

export const CORE_MANAGED_DELEGATION_HOST_OWNER_GRANTS = [
  MANAGED_DELEGATION_GRANTS.host,
] as const;

const PREFERENCES_FILE = 'preferences.json';

export interface DaemonDelegationControlOverrides {
  readonly worktreeExists?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  readonly validateMessageScope?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  readonly localRuntime?: CoreDelegationLocalRuntime;
  readonly turnSpawn?: CoreDelegationControlModuleOptions['turnSpawn'];
  readonly lifetimeCap?: number;
  readonly hostRequestTimeoutMs?: number;
  readonly scopeFence?: CoreDelegationControlModuleOptions['scopeFence'];
  readonly ownership?: CoreDelegationControlModuleOptions['ownership'];
}

export interface DaemonDelegationControlOptions extends DaemonDelegationControlOverrides {
  readonly dataRoot: string;
  readonly toolsNamespace: string;
  readonly resolveScope?: FilesystemScopeResolver;
}

export async function readLifetimeLimitPreference(
  dataRoot: string,
): Promise<
  | { readonly readable: true; readonly value: unknown }
  | { readonly readable: false }
> {
  let raw: string;
  try {
    raw = await readFile(join(dataRoot, PREFERENCES_FILE), 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { readable: true, value: undefined };
    }
    return { readable: false };
  }
  const record = readDesktopPreferencesRecord(raw);
  if (!record) return { readable: false };
  return { readable: true, value: record.managedDelegationLifetimeLimit };
}

function isAppManagedDelegationWorkspace(
  projectId: string,
  isIndexedWorkspace: (projectId: string) => boolean,
): boolean {
  if (
    isBotProjectId(projectId) ||
    projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID
  )
    return true;
  return (
    (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      projectId === PIPELINE_EDITOR_PROJECT_ID) &&
    !isIndexedWorkspace(projectId)
  );
}

function createIndexedWorkspaceLookup(
  dataRoot: string,
): (projectId: string) => boolean {
  const indexPath = join(dataRoot, 'workspaces', 'index.json');
  let cache: { readonly stamp: string; readonly ids: ReadonlySet<string> } = {
    stamp: '',
    ids: new Set(),
  };
  return (projectId: string): boolean => {
    let stamp: string;
    try {
      const stats = statSync(indexPath);
      stamp = `${String(stats.mtimeMs)}:${String(stats.size)}`;
    } catch {
      return false;
    }
    if (stamp !== cache.stamp) {
      const ids = new Set<string>();
      try {
        const parsed: unknown = JSON.parse(readFileSync(indexPath, 'utf8'));
        const workspaces =
          typeof parsed === 'object' &&
          parsed !== null &&
          'workspaces' in parsed
            ? parsed.workspaces
            : undefined;
        const entries: readonly unknown[] = Array.isArray(workspaces)
          ? workspaces
          : [];
        for (const entry of entries)
          if (
            typeof entry === 'object' &&
            entry !== null &&
            'id' in entry &&
            typeof entry.id === 'string'
          )
            ids.add(entry.id);
      } catch {}
      cache = { stamp, ids };
    }
    return cache.ids.has(projectId);
  };
}

export function createDaemonDelegationDirectory(
  dataRoot: string,
  isIndexedWorkspace: (
    projectId: string,
  ) => boolean = createIndexedWorkspaceLookup(dataRoot),
): (scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}) => string {
  return ({ projectId, worktreeId }) =>
    join(
      dataRoot,
      isAppManagedDelegationWorkspace(projectId, isIndexedWorkspace)
        ? 'app-workspaces'
        : 'workspaces',
      projectId,
      'worktree-data',
      worktreeStorageKey(projectId, worktreeId),
      'delegation',
    );
}

export function isCustomBotWorkspace(projectId: string): boolean {
  return projectId !== APP_ADVISOR_PROJECT_ID && isBotProjectId(projectId);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function verifyNoSymlinkedScopeAncestors(
  dataRoot: string,
  segments: readonly string[],
  requiredDepth: number,
): Promise<boolean> {
  let current = dataRoot;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        return false;
      }
    } catch (error) {
      if (isEnoent(error)) {
        return index >= requiredDepth;
      }
      return false;
    }
  }
  return true;
}

export function createDaemonDelegationControlModules(
  options: DaemonDelegationControlOptions,
): CoreDelegationControlModules {
  const { dataRoot, resolveScope } = options;
  const isIndexedWorkspace = createIndexedWorkspaceLookup(dataRoot);

  const scopeSegments = (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): readonly string[] => [
    isAppManagedDelegationWorkspace(scope.projectId, isIndexedWorkspace)
      ? 'app-workspaces'
      : 'workspaces',
    scope.projectId,
    'worktree-data',
    worktreeStorageKey(scope.projectId, scope.worktreeId),
    'delegation',
    'user-messages',
  ];

  const worktreeExists =
    options.worktreeExists ??
    (async (scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }): Promise<boolean> => {
      if (isCustomBotWorkspace(scope.projectId)) return false;
      if (
        isAppManagedDelegationWorkspace(scope.projectId, isIndexedWorkspace)
      ) {
        return verifyNoSymlinkedScopeAncestors(
          dataRoot,
          scopeSegments(scope),
          4,
        );
      }
      if (
        !(await verifyNoSymlinkedScopeAncestors(
          dataRoot,
          scopeSegments(scope),
          0,
        ))
      ) {
        return false;
      }
      if (!resolveScope) return false;
      try {
        const dependencies = await resolveScope(
          { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
          'roots',
        );
        const result = await listFilesystemScopeRoots(
          {
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
          },
          dependencies,
        );
        return result.roots.length > 0;
      } catch {
        return false;
      }
    });

  const validateMessageScope =
    options.validateMessageScope ??
    (async (scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }): Promise<boolean> => {
      if (isCustomBotWorkspace(scope.projectId)) return false;
      if (
        isAppManagedDelegationWorkspace(scope.projectId, isIndexedWorkspace)
      ) {
        return verifyNoSymlinkedScopeAncestors(
          dataRoot,
          scopeSegments(scope),
          4,
        );
      }
      return verifyNoSymlinkedScopeAncestors(dataRoot, scopeSegments(scope), 0);
    });

  return createCoreDelegationControlModules({
    delegationDirectory: createDaemonDelegationDirectory(
      dataRoot,
      isIndexedWorkspace,
    ),
    isRefusedScope: ({ projectId }) => isCustomBotWorkspace(projectId),
    worktreeExists,
    validateMessageScope,
    readConfiguredLifetimeLimit: () => readLifetimeLimitPreference(dataRoot),
    ...(options.localRuntime ? { localRuntime: options.localRuntime } : {}),
    ...(options.turnSpawn ? { turnSpawn: options.turnSpawn } : {}),
    ...(options.scopeFence ? { scopeFence: options.scopeFence } : {}),
    ...(options.lifetimeCap !== undefined
      ? { lifetimeCap: options.lifetimeCap }
      : {}),
    ...(options.hostRequestTimeoutMs !== undefined
      ? { hostRequestTimeoutMs: options.hostRequestTimeoutMs }
      : {}),
    ...(options.ownership ? { ownership: options.ownership } : {}),
  });
}
