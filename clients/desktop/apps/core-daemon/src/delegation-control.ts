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

/**
 * Grants held by the launching desktop's proven peer for managed delegation
 * control (`core.managedDelegation.*`) and native subagent interruption
 * (`worker.agent.subagent.interrupt`).
 */
export const CORE_MANAGED_DELEGATION_CONTROL_CALLER_GRANTS = [
  MANAGED_DELEGATION_GRANTS.control,
  WORKER_AGENT_SUBAGENT_CONTROL_GRANTS.interact,
] as const;

/** Grant held exclusively by the proven daemon owner connection for reverse host requests. */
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
  readonly lifetimeCap?: number;
  readonly hostRequestTimeoutMs?: number;
  readonly scopeFence?: CoreDelegationControlModuleOptions['scopeFence'];
  readonly ownership?: CoreDelegationControlModuleOptions['ownership'];
}

export interface DaemonDelegationControlOptions extends DaemonDelegationControlOverrides {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The build brand's tools namespace (matches `BRAND.tools.namespace`). */
  readonly toolsNamespace: string;
  /** Resolves worktree scopes to verify worktree existence for lifetime extension. */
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

/**
 * Mirrors desktop's `isAppManagedChatWorkspace`: Bots and the shared container
 * viewer are always app-managed; the Plan/Explore, Code Review and pipeline
 * editor sentinels are app-managed only while the workspace index does not
 * register a real workspace under that id.
 */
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

/**
 * Whether `workspaces/index.json` registers `projectId`. Read synchronously
 * (directory resolution is synchronous) and cached by the file's mtime and
 * size; an absent or unreadable index registers nothing, as on desktop.
 */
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
      } catch {
        /* An unreadable index registers nothing. */
      }
      cache = { stamp, ids };
    }
    return cache.ids.has(projectId);
  };
}

/**
 * The scope's `delegation` directory under the daemon's data root, as desktop
 * resolves it: app-managed workspaces live under `app-workspaces`.
 */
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

/**
 * Verifies every path segment below `dataRoot` down through
 * `worktree-data/<key>` (and optional existing `delegation` / `user-messages`
 * subdirectories) with `lstat`, rejecting any symbolic link or non-directory
 * ancestor so storage writes never escape the intended scope directory.
 */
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
        // Missing optional tail directories are safe once requiredDepth is met.
        return index >= requiredDepth;
      }
      return false;
    }
  }
  return true;
}

/**
 * Composes `core.managedDelegation.*` control instructions, proven-owner
 * reverse host-request settlement, and worker-plane `worker.agent.subagent.interrupt`
 * over the daemon's canonical data root (CAN-9909).
 */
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
      // Custom Bots (`bot--<ulid>`) require the Bots Labs gate & folder guard
      // in Electron main; refuse daemon-side writes before any storage access
      // until Bots admission moves onto core-daemon.
      if (isCustomBotWorkspace(scope.projectId)) return false;
      if (
        isAppManagedDelegationWorkspace(scope.projectId, isIndexedWorkspace)
      ) {
        // Require `app-workspaces/<projectId>/worktree-data/<key>` to exist as
        // a non-symlink directory, and reject symlinked `delegation` children.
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
      // Refuse custom Bots (`bot--<ulid>`) before any directory resolution or
      // receipt storage access so disabled/absent/archived Bots are untouched.
      if (isCustomBotWorkspace(scope.projectId)) return false;
      if (
        isAppManagedDelegationWorkspace(scope.projectId, isIndexedWorkspace)
      ) {
        // Require every component through `worktree-data/<key>` to exist and be
        // a non-symlink directory; reject symlinked `delegation` or
        // `user-messages` children too.
        return verifyNoSymlinkedScopeAncestors(
          dataRoot,
          scopeSegments(scope),
          4,
        );
      }
      // For regular workspaces, every existing ancestor component from
      // `workspaces` through `user-messages` must be a non-symlink directory.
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
