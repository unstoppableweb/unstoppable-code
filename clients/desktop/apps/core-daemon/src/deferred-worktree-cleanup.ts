import { isUtf8 } from 'node:buffer';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  FolderEntryCommit,
  FolderEntryUnlink,
} from '@canopy/core-platform';
import { parseRegistryFile } from '@canopy/core-runtime/node/bots/registry-store';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  createIndexedWorkspaceLookup,
  isAppManagedWorkspace,
  panelLayoutModeTargetExists,
  readBoundedContainedUtf8,
  verifyPanelLayoutCleanupStorageKey,
} from '@canopy/core-runtime/node/panels/daemon-panel-layout';
import { resolveContainedRealPath } from '@canopy/core-runtime/node/path-safety';
import { parseDetectedPlansFile } from '@canopy/core-runtime/node/plans';
import {
  createDaemonDetectedPlansPathResolver,
  isCoworkProject,
} from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import { backUpTrackedPlansFile } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  botIdForProjectId,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isCustomBotProject,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  containedFilePresent,
  hasUnfinishedRemoval,
  withAppExcluded,
  type DeferredCleanupExclusion,
} from './deferred-cleanup-exclusion';
import { removeOrphanedWorktreeFolders } from './orphaned-worktree-folders';

const PENDING_REMOVALS_FILE = 'worktree-data-purges.json';
const FIRST_SWEEP_DELAY_MS = 10_000;
const APP_RUNNING_RETRY_MS = 5 * 60_000;

type Container = 'app-workspaces' | 'workspaces';

interface PendingRemoval {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly storageKey: string;
  readonly checkoutName: string;
  readonly includePanelLayoutMode: boolean;
  readonly includePanelLayout: boolean;
  readonly workspaceDeleted: boolean;
}

interface Leftover {
  readonly folder: readonly string[];
  readonly name: string;
  readonly prepare?: (path: string) => Promise<void>;
}

interface RemovalScope {
  readonly container: Container;
  readonly cowork: boolean;
}

export interface DeferredWorktreeCleanupOptions extends DeferredCleanupExclusion {
  readonly commit: FolderEntryCommit;
  readonly unlinkEntry: FolderEntryUnlink | undefined;
  readonly warn: (message: string, error: unknown) => void;
}

function optionalFlag(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function pendingRemoval(value: unknown): PendingRemoval | null {
  if (!isRecord(value)) return null;
  const {
    projectId,
    worktreeId,
    storageKey,
    checkoutName,
    includePanelLayoutMode,
    includePanelLayout,
    workspaceDeleted,
  } = value;
  if (
    !isValidId(projectId) ||
    !isValidId(worktreeId) ||
    !isValidId(storageKey) ||
    typeof checkoutName !== 'string' ||
    !optionalFlag(includePanelLayoutMode) ||
    !optionalFlag(includePanelLayout) ||
    !optionalFlag(workspaceDeleted)
  )
    return null;
  return {
    projectId,
    worktreeId,
    storageKey,
    checkoutName,
    includePanelLayoutMode: includePanelLayoutMode === true,
    includePanelLayout: includePanelLayout === true,
    workspaceDeleted: workspaceDeleted === true,
  };
}

async function readPendingRemovals(
  dataRoot: string,
): Promise<readonly PendingRemoval[]> {
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, PENDING_REMOVALS_FILE),
  );
  if (read.status !== 'ok') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.content);
  } catch {
    return [];
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.pending)
  )
    return [];
  const rows: readonly unknown[] = parsed.pending;
  return rows.flatMap((row) => pendingRemoval(row) ?? []);
}

function sameRemoval(left: PendingRemoval, right: PendingRemoval): boolean {
  return (
    left.projectId === right.projectId &&
    left.worktreeId === right.worktreeId &&
    left.storageKey === right.storageKey &&
    left.checkoutName === right.checkoutName &&
    left.includePanelLayoutMode === right.includePanelLayoutMode &&
    left.includePanelLayout === right.includePanelLayout &&
    left.workspaceDeleted === right.workspaceDeleted
  );
}

async function entryPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false;
    throw error;
  }
}

function keepsPlans(
  dataRoot: string,
  entry: PendingRemoval,
  scope: RemovalScope,
): boolean {
  if (scope.container !== 'workspaces' || scope.cowork) return false;
  try {
    createDaemonDetectedPlansPathResolver(dataRoot)(
      entry.projectId,
      entry.worktreeId,
    );
    return true;
  } catch {
    return false;
  }
}

async function assertReadableDetectedPlans(path: string): Promise<void> {
  const raw = await readFile(path);
  if (!isUtf8(raw)) throw new Error('Invalid UTF-8 detected-plan state');
  parseDetectedPlansFile(raw.toString('utf8'));
}

async function presentLeftovers(
  dataRoot: string,
  entry: PendingRemoval,
  scope: RemovalScope,
): Promise<readonly Leftover[]> {
  const { projectId, storageKey } = entry;
  const plans = keepsPlans(dataRoot, entry, scope);
  if (!plans && !entry.includePanelLayoutMode && !entry.includePanelLayout)
    return [];
  const data = [scope.container, projectId, 'worktree-data', storageKey];
  const candidates: Leftover[] = [
    ...(plans
      ? [
          {
            folder: ['workspaces', projectId, 'plans'],
            name: `${storageKey}.json`,
            prepare: (path: string): Promise<void> =>
              backUpTrackedPlansFile(dataRoot, projectId, path),
          },
          {
            folder: ['workspaces', projectId, 'detected-plans'],
            name: `${storageKey}.json`,
            prepare: assertReadableDetectedPlans,
          },
        ]
      : []),
    { folder: data, name: 'panel-layout.json' },
    { folder: data, name: 'panel-layout-mode.json' },
  ];
  const present: Leftover[] = [];
  for (const leftover of candidates)
    if (await entryPresent(join(dataRoot, ...leftover.folder, leftover.name)))
      present.push(leftover);
  return present;
}

async function customBotRemoved(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return false;
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(dataRoot, 'bots.json'),
  );
  if (read.status !== 'ok') return false;
  const registry = parseRegistryFile(JSON.parse(read.content));
  return (
    registry.kind === 'valid' &&
    !registry.records.some((record) => record.botId === botId)
  );
}

async function codeReviewTargetRemoved(
  dataRoot: string,
  scopeKey: string,
): Promise<boolean> {
  const read = await readBoundedContainedUtf8(
    dataRoot,
    join(
      dataRoot,
      'app-workspaces',
      CODE_REVIEW_CHAT_PROJECT_ID,
      'chats',
      'registry.json',
    ),
  );
  if (read.status !== 'ok') return false;
  const registry: unknown = JSON.parse(read.content);
  return (
    isRecord(registry) &&
    isRecord(registry.targets) &&
    !Object.prototype.hasOwnProperty.call(registry.targets, scopeKey)
  );
}

async function confirmedGone(
  dataRoot: string,
  entry: PendingRemoval,
  scope: RemovalScope,
): Promise<boolean> {
  const { projectId, worktreeId, storageKey } = entry;
  const { container } = scope;
  const target = { dataRoot, container, workspaceId: projectId, worktreeId };
  if (await hasUnfinishedRemoval(dataRoot, projectId)) return false;
  if (
    (await verifyPanelLayoutCleanupStorageKey({ ...target, storageKey })) !==
    'ok'
  )
    return false;
  if (projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return true;
  if ((await panelLayoutModeTargetExists(target)).state !== 'absent')
    return false;
  if (container === 'app-workspaces') {
    if (projectId === CODE_REVIEW_CHAT_PROJECT_ID)
      return codeReviewTargetRemoved(dataRoot, worktreeId);
    if (projectId === PLAN_EXPLORE_CHAT_PROJECT_ID)
      return containedFilePresent(
        dataRoot,
        'plan-explore-chats',
        'registry.json',
      );
    if (entry.workspaceDeleted)
      return (
        isCustomBotProject(projectId) && customBotRemoved(dataRoot, projectId)
      );
    return containedFilePresent(
      dataRoot,
      container,
      projectId,
      'work-entries.json',
    );
  }
  if (!(await containedFilePresent(dataRoot, container, 'index.json')))
    return false;
  const project = await createIndexedWorkspaceLookup(dataRoot)(projectId);
  if (entry.workspaceDeleted) return project === 'absent';
  if (project !== 'indexed') return false;
  if (scope.cowork)
    return containedFilePresent(
      dataRoot,
      container,
      projectId,
      'work-entries.json',
    );
  const neverOrdered =
    entry.includePanelLayout &&
    !entry.includePanelLayoutMode &&
    entry.checkoutName === worktreeId;
  return (
    !neverOrdered &&
    containedFilePresent(dataRoot, container, projectId, 'worktrees.json')
  );
}

async function removeLeftover(
  options: DeferredWorktreeCleanupOptions,
  leftover: Leftover,
  stillGone: () => Promise<boolean>,
): Promise<boolean> {
  const { dataRoot, commit } = options;
  const folderPath = join(dataRoot, ...leftover.folder);
  const path = join(folderPath, leftover.name);
  await resolveContainedRealPath(dataRoot, path);
  const folder = await lstat(folderPath, { bigint: true });
  const file = await lstat(path, { bigint: true });
  if (!folder.isDirectory() || !file.isFile())
    throw new Error('A removed worktree left something other than a file.');
  await leftover.prepare?.(path);
  if (!(await stillGone())) return false;
  commit('unlink', dataRoot, {
    components: [...leftover.folder, leftover.name],
    folder: `${folder.dev}:${folder.ino}`,
    entry: `${file.dev}:${file.ino}`,
  });
  return true;
}

async function finishRemoval(
  options: DeferredWorktreeCleanupOptions,
  entry: PendingRemoval,
  signal: AbortSignal,
): Promise<'settled' | 'app-running'> {
  const { dataRoot } = options;
  const scopeNow = async (): Promise<RemovalScope> => ({
    container: (await isAppManagedWorkspace(
      entry.projectId,
      createIndexedWorkspaceLookup(dataRoot),
    ))
      ? 'app-workspaces'
      : 'workspaces',
    cowork: await isCoworkProject(dataRoot, entry.projectId),
  });
  if ((await presentLeftovers(dataRoot, entry, await scopeNow())).length === 0)
    return 'settled';
  return withAppExcluded<'settled'>(
    options,
    entry.projectId,
    signal,
    async () => {
      const scope = await scopeNow();
      const stillGone = async (): Promise<boolean> =>
        !signal.aborted &&
        (await readPendingRemovals(dataRoot)).some((current) =>
          sameRemoval(current, entry),
        ) &&
        (await confirmedGone(dataRoot, entry, scope)) &&
        !signal.aborted;
      if (!(await stillGone())) return 'settled';
      for (const leftover of await presentLeftovers(dataRoot, entry, scope))
        if (!(await removeLeftover(options, leftover, stillGone))) break;
      return 'settled';
    },
  );
}

export async function sweepDeferredWorktreeCleanup(
  options: DeferredWorktreeCleanupOptions,
  signal: AbortSignal,
): Promise<'settled' | 'app-running'> {
  for (const entry of await readPendingRemovals(options.dataRoot)) {
    if (signal.aborted) break;
    try {
      if ((await finishRemoval(options, entry, signal)) === 'app-running')
        return 'app-running';
    } catch (error) {
      if (!signal.aborted)
        options.warn(
          "Couldn't finish removing a deleted worktree's saved data; it was left in place.",
          error,
        );
    }
  }
  const { unlinkEntry } = options;
  if (unlinkEntry === undefined) return 'settled';
  return removeOrphanedWorktreeFolders(
    { ...options, unlinkEntry },
    signal,
    (error) =>
      options.warn(
        "Couldn't finish removing a deleted worktree's folder; the rest was left in place.",
        error,
      ),
  );
}

export interface DeferredWorktreeCleanup {
  clientLeft(): void;
  stop(): Promise<void>;
}

export function startDeferredWorktreeCleanup(
  options: DeferredWorktreeCleanupOptions,
): DeferredWorktreeCleanup {
  const stopping = new AbortController();
  let pending:
    | { readonly timer: NodeJS.Timeout; readonly retry: boolean }
    | undefined;
  let running: Promise<void> = Promise.resolve();
  const schedule = (delayMs: number, retry: boolean): void => {
    if (stopping.signal.aborted) return;
    if (pending !== undefined) {
      if (retry || !pending.retry) return;
      clearTimeout(pending.timer);
    }
    const timer = setTimeout(sweep, delayMs);
    timer.unref();
    pending = { timer, retry };
  };
  const sweep = (): void => {
    pending = undefined;
    running = running
      .then(() => sweepDeferredWorktreeCleanup(options, stopping.signal))
      .then(
        (outcome) => {
          if (outcome === 'app-running') schedule(APP_RUNNING_RETRY_MS, true);
        },
        (error: unknown) =>
          options.warn(
            "Couldn't check for unfinished worktree removals.",
            error,
          ),
      );
  };
  schedule(FIRST_SWEEP_DELAY_MS, false);
  return {
    clientLeft: () => schedule(FIRST_SWEEP_DELAY_MS, false),
    stop: async () => {
      stopping.abort();
      clearTimeout(pending?.timer);
      pending = undefined;
      await running;
    },
  };
}
