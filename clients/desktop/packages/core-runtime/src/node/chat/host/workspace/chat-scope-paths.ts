import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
} from '@canopy/protocol/chat-targets';
import {
  IdentifierValidationError,
  isWindowsDeviceName,
  isWorkspaceId,
  validateId,
} from '../../../identifiers';
import type { WorkspacePort, WorktreeTargetIds } from './port';

/**
 * The host registries the chat scope path family reads. Every lookup is
 * synchronous; a host that cannot answer one refuses by throwing.
 */
export interface ChatScopeRegistries {
  /** Whether `projectId` is a registered user workspace (any type). */
  isRegisteredWorkspace: (projectId: string) => boolean;
  /** Whether the workspace's chat files live under `app-workspaces/<id>`. */
  isAppManagedChatWorkspace: (workspaceId: string) => boolean;
  /** The owned-storage path segment for a worktree. */
  worktreeStorageKey: (workspaceId: string, worktreeId: string) => string;
  /** The real cowork workspace for a legacy standalone chat key. */
  coworkWorkspaceId: (legacyOrWorkspaceId: string) => string;
  /** Whether this is an admitted workflow assistant scope; throws while not admitted. */
  isWorkflowAssistantChatScope: (
    projectId: string,
    worktreeId: string,
  ) => boolean;
  /** The worktree a plan-explore scope borrows, or `null` when unregistered. */
  planExploreTarget: (planId: string) => WorktreeTargetIds | null;
  /** The worktree a code-review scope borrows, or `null` when unregistered. */
  codeReviewTarget: (scopeKey: string) => WorktreeTargetIds | null;
}

export interface ChatScopePathsOptions {
  /** The chat data root, read on every call (the host may switch it per call). */
  dataRoot: () => string;
  registries: ChatScopeRegistries;
  /**
   * Optional real-path confinement. When given, the nearest existing ancestor
   * of every resolved path must also resolve under the real data root, and a
   * dangling symlink on the way is refused, so no symlink inside the root can
   * redirect chat files outside it.
   */
  realPaths?: ChatScopeRealPaths;
}

/** The filesystem reads real-path confinement needs (`fs.realpathSync.native`, `fs.lstatSync`). */
export interface ChatScopeRealPaths {
  realpath: (path: string) => string;
  /** Whether `path` is itself a symbolic link; `false` when it is absent. */
  isSymbolicLink: (path: string) => boolean;
}

export type ChatScopePaths = Pick<
  WorkspacePort,
  | 'resolveChatTabsFilePath'
  | 'resolveChatArchivesFilePath'
  | 'resolveChatJournalFilePath'
  | 'resolveRegisteredChatWorktree'
>;

/** A resolved chat persistence path would leave the chat data root. */
export class ChatScopePathEscapeError extends Error {
  readonly code = 'chat_scope_path_escape';

  constructor() {
    super('Resolved chat persistence path escapes the data directory');
    this.name = 'ChatScopePathEscapeError';
  }
}

function assertNotDeviceName(value: string, label: string): void {
  if (isWindowsDeviceName(value)) {
    throw new IdentifierValidationError(
      `Invalid ${label}: must not name a Windows device`,
    );
  }
}

/**
 * A chat worktree id accepts every id the shared W5 workspace-id schema
 * accepts — both the portable `[A-Za-z0-9_-]{1,128}` and the historical
 * lowercase `[a-z0-9][a-z0-9-]{0,254}` forms — and never names a Windows
 * device. Rejects traversal, separators, absolute paths and NUL before the
 * id reaches any path.
 */
export function validateChatWorktreeId(
  worktreeId: unknown,
): asserts worktreeId is string {
  if (!isWorkspaceId(worktreeId)) {
    throw new IdentifierValidationError(
      'Invalid worktreeId: must match the workspace id charset',
    );
  }
}

/** The chat scope id contract: both ids pass the workspace id charset rules. */
export function validateChatScopeIds(
  projectId: unknown,
  worktreeId: unknown,
): void {
  if (!isWorkspaceId(projectId)) {
    throw new IdentifierValidationError(
      'Invalid projectId: must match the workspace id charset',
    );
  }
  validateChatWorktreeId(worktreeId);
}

/** A host-derived key (storage key, cowork workspace id) must be one safe segment. */
function validateKeySegment(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value === '' ||
    value === '.' ||
    value === '..' ||
    /[/\\\0]/.test(value)
  ) {
    throw new IdentifierValidationError(
      `Invalid ${label}: must be a single path component`,
    );
  }
  assertNotDeviceName(value, label);
  return value;
}

function isWithin(root: string, filePath: string): boolean {
  const relativePath = relative(root, filePath);
  return !(
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  );
}

function nearestExistingRealpath(
  filePath: string,
  realPaths: ChatScopeRealPaths,
): string {
  let current = filePath;
  for (;;) {
    try {
      return realPaths.realpath(current);
    } catch (error) {
      const code: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'code')
          : undefined;
      const parent = dirname(current);
      // Only a missing entry walks up; any other failure refuses.
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current)
        throw new ChatScopePathEscapeError();
      // A dangling link would be followed by the first write: refuse it.
      if (realPaths.isSymbolicLink(current))
        throw new ChatScopePathEscapeError();
      current = parent;
    }
  }
}

/** The registry hop result must carry own string ids (never prototype values). */
function ownTargetIds(value: unknown): WorktreeTargetIds {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Chat scope registry returned an invalid worktree target');
  }
  const projectId: unknown = Object.prototype.hasOwnProperty.call(
    value,
    'projectId',
  )
    ? Reflect.get(value, 'projectId')
    : undefined;
  const worktreeId: unknown = Object.prototype.hasOwnProperty.call(
    value,
    'worktreeId',
  )
    ? Reflect.get(value, 'worktreeId')
    : undefined;
  if (
    typeof projectId !== 'string' ||
    projectId === '' ||
    typeof worktreeId !== 'string' ||
    worktreeId === ''
  ) {
    throw new Error('Chat scope registry returned an invalid worktree target');
  }
  return { projectId, worktreeId };
}

/**
 * Follows registry-backed chat scopes (plan-explore by planId, code-review by
 * `projectId--worktreeId` scope key) to the real worktree they borrow; other
 * scopes return unchanged. An unregistered borrowing scope or a registry
 * cycle throws. Ids are not validated here: path callers validate.
 */
export function resolveRegisteredChatWorktreeOver(
  registries: Pick<
    ChatScopeRegistries,
    'planExploreTarget' | 'codeReviewTarget'
  >,
  projectId: string,
  worktreeId: string,
): WorktreeTargetIds {
  const hop = (target: WorktreeTargetIds): WorktreeTargetIds | undefined => {
    if (target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
      const ref = registries.planExploreTarget(target.worktreeId);
      if (!ref) {
        throw new Error(
          `No plan-explore target registered for plan ${target.worktreeId}`,
        );
      }
      return ownTargetIds(ref);
    }
    if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
      const ref = registries.codeReviewTarget(target.worktreeId);
      if (!ref) {
        throw new Error(
          `No code-review target registered for scope ${target.worktreeId}`,
        );
      }
      return ownTargetIds(ref);
    }
    return undefined;
  };
  let target: WorktreeTargetIds = { projectId, worktreeId };
  const visited = new Set<string>();
  for (let next = hop(target); next; next = hop(target)) {
    // A registry entry that leads back to a visited scope never resolves.
    const key = `${next.projectId}\0${next.worktreeId}`;
    if (visited.has(key))
      throw new Error(`Chat scope ${worktreeId} has a cyclic worktree target`);
    visited.add(key);
    target = next;
  }
  return target;
}

/**
 * The chat scope path family over `(dataRoot, registries)`: the one place
 * that maps a chat scope to its tabs, archives and journal files. Every path
 * is validated and confined to the data root.
 */
export function createChatScopePaths(
  options: ChatScopePathsOptions,
): ChatScopePaths {
  const { registries, realPaths } = options;

  const confine = (filePath: string): string => {
    const root = options.dataRoot();
    if (!isAbsolute(root) || !isWithin(root, filePath))
      throw new ChatScopePathEscapeError();
    if (realPaths) {
      const realRoot = nearestExistingRealpath(root, realPaths);
      if (!isWithin(realRoot, nearestExistingRealpath(filePath, realPaths)))
        throw new ChatScopePathEscapeError();
    }
    return filePath;
  };

  const chatRoot = (workspaceId: string): string => {
    const root = options.dataRoot();
    return registries.isAppManagedChatWorkspace(workspaceId)
      ? join(root, 'app-workspaces', workspaceId)
      : join(root, 'workspaces', workspaceId);
  };

  const storageKey = (workspaceId: string, worktreeId: string): string =>
    validateKeySegment(
      registries.worktreeStorageKey(workspaceId, worktreeId),
      'worktreeId',
    );

  const workspaceFile = (
    family: 'chats' | 'chat-archives',
    workspaceId: string,
    worktreeId: string,
  ): string => {
    const key = storageKey(workspaceId, worktreeId);
    // Archive keys keep the stricter id charset (CAN-7346).
    if (family === 'chat-archives') validateId(key, 'worktreeId');
    return join(chatRoot(workspaceId), family, `${key}.json`);
  };

  const coworkWorkspaceId = (worktreeId: string): string =>
    validateKeySegment(
      registries.coworkWorkspaceId(worktreeId),
      'cowork workspaceId',
    );

  const resolveChatTabsFilePath = (
    projectId: string,
    worktreeId: string,
  ): string => {
    validateChatScopeIds(projectId, worktreeId);
    let filePath: string;
    if (registries.isWorkflowAssistantChatScope(projectId, worktreeId)) {
      filePath = join(
        options.dataRoot(),
        WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
        'chats',
        `${worktreeId}.json`,
      );
    } else if (registries.isRegisteredWorkspace(projectId)) {
      filePath = workspaceFile('chats', projectId, worktreeId);
    } else if (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
      filePath = join(
        options.dataRoot(),
        'plan-explore-chats',
        `${worktreeId}.json`,
      );
    } else if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
      filePath = join(chatRoot(projectId), 'chats', `${worktreeId}.json`);
    } else if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      filePath = workspaceFile(
        'chats',
        coworkWorkspaceId(worktreeId),
        COWORK_HOME_WORKTREE_ID,
      );
    } else {
      filePath = workspaceFile('chats', projectId, worktreeId);
    }
    return confine(filePath);
  };

  return {
    resolveChatTabsFilePath,

    // The journal sits beside the scope's `chats/` directory; deriving it from
    // the canonical tabs path keeps every sentinel and entry key.
    resolveChatJournalFilePath(projectId, worktreeId) {
      const tabsPath = resolveChatTabsFilePath(projectId, worktreeId);
      const fileName = basename(tabsPath).replace(/\.json$/, '.jsonl');
      return confine(
        join(dirname(dirname(tabsPath)), 'chat-journals', fileName),
      );
    },

    // Every branch mirrors the tabs family so the legacy migration sees the
    // same archive family whichever alias admitted the scope.
    resolveChatArchivesFilePath(projectId, worktreeId) {
      validateChatScopeIds(projectId, worktreeId);
      let filePath: string;
      if (registries.isWorkflowAssistantChatScope(projectId, worktreeId)) {
        filePath = join(
          options.dataRoot(),
          WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
          'chat-archives',
          `${worktreeId}.json`,
        );
      } else if (registries.isRegisteredWorkspace(projectId)) {
        filePath = workspaceFile('chat-archives', projectId, worktreeId);
      } else if (projectId === STANDALONE_CHAT_PROJECT_ID) {
        // Legacy sentinel keying carries the cowork workspace id in worktreeId.
        filePath = workspaceFile(
          'chat-archives',
          coworkWorkspaceId(worktreeId),
          COWORK_HOME_WORKTREE_ID,
        );
      } else {
        // Plan-explore and code-review sentinels keep their
        // `{chat root}/chat-archives/{scope}.json` family.
        filePath = workspaceFile('chat-archives', projectId, worktreeId);
      }
      return confine(filePath);
    },

    resolveRegisteredChatWorktree: (projectId, worktreeId) =>
      resolveRegisteredChatWorktreeOver(registries, projectId, worktreeId),
  };
}

/** Electron main's legacy plan explore folder under the data root. */
export const PLAN_EXPLORE_CHATS_DIR = 'plan-explore-chats';

/**
 * Whether a plan id names main's registry file itself as its tabs file
 * (`plan-explore-chats/registry.json`, in any letter case, as a
 * case-insensitive file system would): never a chat scope.
 */
export function isPlanExploreRegistryPlanId(planId: string): boolean {
  return `${planId}.json`.toLowerCase() === 'registry.json';
}

/** What core-daemon would do to a data-root legacy chat path. */
export type DataRootLegacyAccess = 'delete' | 'write';

/**
 * CAN-9908 G7 (OWNERSHIP ROW CHANGE, plan_explore_registry): the one
 * data-root legacy chat path core-daemon may touch, and only to delete it:
 * `<data>/plan-explore-chats/{planId}.json`, a served plan explore scope's
 * legacy tabs file, removed when its chats are deleted or its format 4 copy
 * has been read back. Electron main stays the only writer: a write or create
 * there, main's `registry.json`, a backup, a nested path and every other
 * data-root path are refused.
 */
export function daemonMayAccessDataRootLegacyPath(
  dataRoot: string,
  path: string,
  access: DataRootLegacyAccess,
): boolean {
  if (access !== 'delete') return false;
  const target = resolve(path);
  if (dirname(target) !== resolve(dataRoot, PLAN_EXPLORE_CHATS_DIR))
    return false;
  const name = basename(target);
  if (!name.endsWith('.json')) return false;
  const planId = name.slice(0, -'.json'.length);
  if (isPlanExploreRegistryPlanId(planId)) return false;
  try {
    validateChatWorktreeId(planId);
  } catch {
    return false;
  }
  return true;
}

/** A plan explore scope's legacy files, as its path family resolves them. */
export interface PlanExploreLegacyPaths {
  readonly tabs: string;
  readonly archives: string;
  readonly journal: string;
  /** The scope's version 2 authority manifest. */
  readonly manifest: string;
}

/**
 * CAN-9908 G7: whether core-daemon may serve a plan explore scope, before
 * any repository I/O; null when it may, else why not. The repository removes
 * every legacy file of a scope it deletes, and migrates a scope with no
 * version 2 manifest from its legacy files, which writes beside them and in
 * the data root (a probe folder, a corrupt file set aside). So the daemon
 * serves a plan explore scope only while each legacy file it holds is one
 * the daemon may delete ({@link daemonMayAccessDataRootLegacyPath}), and a
 * legacy tabs file only once the scope has its manifest. Electron main
 * routes by the same answer (daemon-chat-scope-owner.ts), so a scope the
 * daemon would refuse stays main's.
 */
export function planExploreLegacyFenceRefusal(
  dataRoot: string,
  paths: PlanExploreLegacyPaths,
  present: (path: string) => boolean,
): string | null {
  for (const family of [paths.tabs, paths.archives, paths.journal])
    for (const path of [family, `${family}.bak`])
      if (
        present(path) &&
        !daemonMayAccessDataRootLegacyPath(dataRoot, path, 'delete')
      )
        return 'Plan explore chats with legacy files outside the plan explore folder are not served by the daemon.';
  if (
    present(paths.tabs) &&
    !present(paths.manifest) &&
    !daemonMayAccessDataRootLegacyPath(dataRoot, paths.tabs, 'write')
  )
    return 'Plan explore chats that still need migration are not served by the daemon.';
  return null;
}

/** A plan explore scope's version 2 manifest (ChatStorageV2.fromLegacyPaths). */
export function planExploreManifestPath(
  dataRoot: string,
  planId: string,
): string {
  return join(
    dataRoot,
    'chat-storage-manifests',
    `${PLAN_EXPLORE_CHATS_DIR}-${planId}.json`,
  );
}
