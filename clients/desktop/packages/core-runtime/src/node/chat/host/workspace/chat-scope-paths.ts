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

export interface ChatScopeRegistries {
  isRegisteredWorkspace: (projectId: string) => boolean;
  isAppManagedChatWorkspace: (workspaceId: string) => boolean;
  worktreeStorageKey: (workspaceId: string, worktreeId: string) => string;
  coworkWorkspaceId: (legacyOrWorkspaceId: string) => string;
  isWorkflowAssistantChatScope: (
    projectId: string,
    worktreeId: string,
  ) => boolean;
  planExploreTarget: (planId: string) => WorktreeTargetIds | null;
  codeReviewTarget: (scopeKey: string) => WorktreeTargetIds | null;
}

export interface ChatScopePathsOptions {
  dataRoot: () => string;
  registries: ChatScopeRegistries;
  realPaths?: ChatScopeRealPaths;
}

export interface ChatScopeRealPaths {
  realpath: (path: string) => string;
  isSymbolicLink: (path: string) => boolean;
}

export type ChatScopePaths = Pick<
  WorkspacePort,
  | 'resolveChatTabsFilePath'
  | 'resolveChatArchivesFilePath'
  | 'resolveChatJournalFilePath'
  | 'resolveRegisteredChatWorktree'
>;

export function workflowAssistantChatsRoot(dataRoot: string): string {
  return join(dataRoot, WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
}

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

export function validateChatWorktreeId(
  worktreeId: unknown,
): asserts worktreeId is string {
  if (!isWorkspaceId(worktreeId)) {
    throw new IdentifierValidationError(
      'Invalid worktreeId: must match the workspace id charset',
    );
  }
}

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
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current)
        throw new ChatScopePathEscapeError();
      if (realPaths.isSymbolicLink(current))
        throw new ChatScopePathEscapeError();
      current = parent;
    }
  }
}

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
    const key = `${next.projectId}\0${next.worktreeId}`;
    if (visited.has(key))
      throw new Error(`Chat scope ${worktreeId} has a cyclic worktree target`);
    visited.add(key);
    target = next;
  }
  return target;
}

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

    resolveChatJournalFilePath(projectId, worktreeId) {
      const tabsPath = resolveChatTabsFilePath(projectId, worktreeId);
      const fileName = basename(tabsPath).replace(/\.json$/, '.jsonl');
      return confine(
        join(dirname(dirname(tabsPath)), 'chat-journals', fileName),
      );
    },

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
        filePath = workspaceFile(
          'chat-archives',
          coworkWorkspaceId(worktreeId),
          COWORK_HOME_WORKTREE_ID,
        );
      } else {
        filePath = workspaceFile('chat-archives', projectId, worktreeId);
      }
      return confine(filePath);
    },

    resolveRegisteredChatWorktree: (projectId, worktreeId) =>
      resolveRegisteredChatWorktreeOver(registries, projectId, worktreeId),
  };
}

export const PLAN_EXPLORE_CHATS_DIR = 'plan-explore-chats';

export function isPlanExploreRegistryPlanId(planId: string): boolean {
  return `${planId}.json`.toLowerCase() === 'registry.json';
}

export type DataRootLegacyAccess = 'delete' | 'write';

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

export interface PlanExploreLegacyPaths {
  readonly tabs: string;
  readonly archives: string;
  readonly journal: string;
  readonly manifest: string;
}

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
