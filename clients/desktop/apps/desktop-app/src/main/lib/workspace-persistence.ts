import {
  createWorkspaceConfigNormalizer,
  mcpScopeKeyForOwner,
  normalizeStringList,
  ownedPluginDefaults,
  type WorkspaceConfigDetail,
} from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { CanopyOperationError } from '@canopy/core-runtime';

export {
  normalizeCoworkSettings,
  type StoredWorkspaceManifestFields,
} from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
  worktreeCheckoutName,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { createW5RecordImageRepositories } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readDesktopLocalSandboxEnabled } from '@canopy/core-platform/local-sandbox/labs-choice';
import { createDesktopLocalSandboxStore } from './desktop-local-sandbox-store';
import { withW5RepositoryLock } from './w5-repository-locks';
import {
  withW5Commit,
  runW5ReadView,
  isDefiniteW5Refusal,
  type W5CommitOptions,
} from './w5-commit-log-file-store';
import {
  createW5ImageReadCache,
  deferUntilW5ReadViewCloses,
} from './w5-read-view';
import {
  afterW5Apply,
  afterW5Commit,
  currentW5CommitScope,
  onW5Abort,
} from './w5-commit-scope';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  publishSidebarItemGroupsChanged,
  type SidebarGroupRegistryReconciliation,
} from './sidebar-item-groups';
import { createHash, randomUUID } from 'node:crypto';
import {
  entryPresent,
  initialWorktreeCheckoutRootIn,
  SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR,
} from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { join } from 'node:path';
import {
  isWorkspaceWorktreeCheckoutRootKnown,
  rememberWorkspaceWorktreeCheckoutRoot,
} from '@canopy/desktop-shared/node/lib/worktree-checkout-roots';
import { isDeepStrictEqual } from 'node:util';
import {
  normalizeWorkspaceOwner,
  normalizeWorkspaceDetachedOwner,
  normalizeWorkspaceOwnershipTransfer,
} from '@canopy/desktop-shared/lib/workspace-owner';
import type {
  ChatTabPluginSelections,
  HookOverrides,
  PluginSelectionTombstones,
  WorkspaceConfigFile,
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
  WorkspaceDetachedOwner,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { normalizeHookInputMap } from '@canopy/desktop-shared/hooks';
import { normalizeWorkspacePlanDetection } from '@canopy/protocol/plan-detection';
import { normalizeSuppressedRepoIds } from '@canopy/core-runtime/node/workspace/source-overlay';
import { CloudProjectBindingSchema } from '@canopy/protocol/memory-sync';
import type { WorkspaceCloudBindingCompare } from './worktree-record-decisions';
import {
  isChatTabPluginSelections,
  normalizePluginSelections,
} from '@canopy/desktop-shared/lib/plugin-selections-normalization';
import {
  normalizePluginSelectionTombstones,
  pluginSelectionsEqual,
  hasLegacyAccountMcpRefs,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { normalizeScriptInputMap } from '@canopy/desktop-shared/scripts';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '@canopy/protocol/canopy-core';
import {
  WORKSPACE_MANIFEST_KEYS,
  WORKSPACE_MANIFEST_REPOSITORY_KEYS,
} from '@canopy/core-runtime/node/w5/workspace-metadata/manifest-keys';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import { W5FileWriteRefusedError } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import {
  w5RecordReadPaths,
  getWorkspaceDir,
  getDataDir,
  getWorkspaceWorktreeDir,
  getWorkspacesRootDir,
  getWorktreeDiscoveryFilePath,
} from './paths';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { runWorktreeListAfterWriteEffects } from './worktree-list-after-write-effects';
import { desktopW5FileStore } from './w5-commit-log-file-store';
import {
  W5AuthorityUnreachableError,
  w5NamedUnreadable,
  type PersistedFileAuthority,
  type W5NamedUnreadableError,
} from './w5-file-store';
import {
  diffWorktreePipelineResultsSeen,
  markWorktreePipelineResultsSeen,
} from './worktree-pipeline-results-seen';
import {
  withWorktreeDiscovery,
  parseWorktreeList,
  WorktreeRegistryUnreadableError,
  type WorktreeListRead,
} from './worktree-list-repository';
import {
  WorkspaceConfigUnreadableError,
  type WorkspaceManifestRead,
} from '@canopy/core-runtime/node/w5/workspace-manifest-repository';
import type { WorkspaceManifestRepository } from './workspace-manifest-repository';
import {
  WORKSPACE_MANIFEST_STORAGE,
  WORKTREE_LIST_STORAGE,
  withStorageAdmission,
} from './w5-storage';
import {
  ACCOUNT_MCP_REF_LOADER_WAIT,
  normalizeAccountMcpSelections,
  normalizeAccountMcpTombstones,
} from '../mcp/account-catalog';
import {
  projectPluginDefaultsWritten,
  projectPluginLayerChanged,
  readThroughProjectPluginDefaults,
  type ProjectPluginDefaults,
} from '../plugins/project-plugin-defaults-cache';
import { logMainProcessWarn } from './main-process-logging';
import { runW5PreEffectUnit } from './w5-pre-effect-retry';
import { addOrganizationSourceHookBindings } from '@canopy/core-runtime/node/workspace/source-hook-context-bindings';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { notifyWorkspaceMemoryBindingChanged } from './workspace-memory-binding-events';
import {
  inMcpRefRewritePhase,
  recordMcpRefRewriteFailure,
} from '../mcp/server-ref-rewrite-outcome';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

/** Main's composition of the shared manifest normalizer (CAN-8809). */
export const desktopWorkspaceConfigNormalizer = createWorkspaceConfigNormalizer(
  {
    normalizeHookInputMap,
    normalizePluginSelections,
    isChatTabPluginSelections,
  },
);
const { normalizeWorkspaceConfig, isStoredHookAction } =
  desktopWorkspaceConfigNormalizer;
export { isStoredHookAction };

export { WorkspaceConfigUnreadableError } from '@canopy/core-runtime/node/w5/workspace-manifest-repository';
export { WorktreeRegistryUnreadableError } from './worktree-list-repository';
export type { PersistedFileAuthority } from './w5-file-store';

export interface WorktreeRegistryWriteOptions {
  /** Decide this list replacement under the existing lock, before post-write effects. */
  w5Commit?: W5CommitOptions;
  groupMutation?: boolean;
  requireAuthoritativeRead?: boolean;
  /** Refuse a mutation that is not allowed to create the registry. */
  requireExistingRead?: boolean;
  /** Refuse to initialize a list for an operation on an existing workspace. */
  requireExistingList?: boolean;
  /** Exact removed incarnations a composition rollback may restore. */
  restoreWorktrees?: readonly Pick<WorktreeData, 'uuid' | 'createdAt'>[];
  /** Allows a locked read decision without replacing the list. */
  shouldWrite?: () => boolean;
  /** Runs under the list lock once the write is durable. */
  afterApply?: () => void;
  sidebarItemGroupId?: string;
  newItemId?: string;
  beforeWrite?: () => void;
  afterWrite?: () => Promise<void>;
  onListLockHeld?: (elapsedMs: number) => void;
  localSandboxEnabled?: boolean;
  sandboxAdmission?: WorktreeSandboxAdmission;
}

export type WorktreeSandboxAdmission = (
  workspaceId: string,
  row: Pick<WorktreeData, 'uuid' | 'createdAt'>,
) => boolean;

type WorktreeRegistryReconciler = (
  workspaceId: string,
  current: WorktreeData[],
  next: WorktreeData[],
  options?: WorktreeRegistryWriteOptions,
  /**
   * Ids of rows on disk this version cannot read. The write keeps them, so
   * their sidebar-group membership must be kept too (CAN-3803).
   */
  retainedItemIds?: readonly string[],
) => Promise<SidebarGroupRegistryReconciliation<WorktreeData>>;

let worktreeRegistryReconciler: WorktreeRegistryReconciler | undefined;

/** Host initialization installs membership policy without moving this writer. */
export function setWorktreeRegistryReconciler(
  reconciler: WorktreeRegistryReconciler,
): void {
  worktreeRegistryReconciler = reconciler;
}

const recordImages = createW5RecordImageRepositories({
  root: getWorkspacesRootDir,
  store: desktopW5FileStore,
});
const rawWorkspaceManifestRepository =
  recordImages.manifest<WorkspaceConfigFile>({
    writer: WORKSPACE_MANIFEST_STORAGE.writer,
    // Every manifest field this version reads; any other field is kept.
    knownFields: new Set(WORKSPACE_MANIFEST_KEYS),
    knownRepoFields: new Set(WORKSPACE_MANIFEST_REPOSITORY_KEYS),
  });

const workspaceManifestRepository: WorkspaceManifestRepository = {
  ...rawWorkspaceManifestRepository,
  serialize: (workspaceId, work) =>
    withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
      rawWorkspaceManifestRepository.serialize(workspaceId, work),
    ),
  replace: (workspaceId, config, previous) =>
    withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
      rawWorkspaceManifestRepository.replace(workspaceId, config, previous),
    ),
  replaceDocument: (workspaceId, document, previous) =>
    withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
      rawWorkspaceManifestRepository.replaceDocument(
        workspaceId,
        document,
        previous,
      ),
    ),
};

const workspaceOwnerRevisions = new Map<string, number>();

export function getWorkspaceOwnerRevision(workspaceId: string): number {
  return workspaceOwnerRevisions.get(workspaceId) ?? 0;
}

async function recordWorkspaceOwnerChange(
  workspaceId: string,
  previous: WorkspaceManifestRead,
  owner: unknown,
): Promise<void> {
  const before =
    previous.authority === 'ok' ? previous.document.owner : undefined;
  if (isDeepStrictEqual(before, owner)) return;
  await afterW5Apply(() => {
    workspaceOwnerRevisions.set(
      workspaceId,
      getWorkspaceOwnerRevision(workspaceId) + 1,
    );
  });
}

/** The desktop's `workspace.json` repository (CAN-3800). */
export function getWorkspaceManifestRepository(): WorkspaceManifestRepository {
  return workspaceManifestRepository;
}

/** Every worktree row field this version reads; any other field is kept. */
const WORKTREE_ROW_FIELDS: Record<keyof WorktreeData, true> = {
  replica: true,
  uuid: true,
  displayName: true,
  storageKey: true,
  branchName: true,
  createdAt: true,
  restoredFromFilesOnlyArchiveId: true,
  pinned: true,
  lastTouchedAt: true,
  pendingArchiveBranchDeletion: true,
  pendingArchiveBranchDeletions: true,
  discovery: true,
  branchPromptSent: true,
  status: true,
  label: true,
  labelSource: true,
  labelProvisional: true,
  seenPipelineExecutionIds: true,
  trackedBaseBranch: true,
  trackedRepoBaseBranches: true,
  lastKnownPrStatus: true,
  pausedHookKeys: true,
  branchGroupingOverride: true,
  branchGroupingParentWorktreeId: true,
  chatBadges: true,
  healthIssue: true,
  hidden: true,
  setupPhase: true,
  creation: true,
  createdBy: true,
  includedRepoIds: true,
  splitRecoveryRequired: true,
  compatibilitySymlinks: true,
  adhocTransitionSource: true,
};

const worktreeListRepository = withWorktreeDiscovery(
  recordImages.worktrees<WorktreeData>({
    writer: WORKTREE_LIST_STORAGE.writer,
    readRow: (row) => row,
    knownRowFields: new Set(Object.keys(WORKTREE_ROW_FIELDS)),
    async localReplicaContext(workspaceId) {
      const read = await readWorkspaceConfigDetailed(workspaceId);
      // Missing/degraded configuration cannot establish repository membership.
      // Keep a never-recorded row unchanged until its existing writer knows it.
      if (read.authority !== 'ok') return undefined;
      return {
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        repoIds: read.config.repos.map((repo) => repo.id),
      };
    },
  }),
  getWorktreeDiscoveryFilePath,
);

// Keep stale-snapshot tombstones for the process lifetime. The key includes
// createdAt, so a newly-created worktree can reuse the same animal id without
// being filtered, while delayed renderer saves cannot resurrect archived rows.
const recentlyRemovedWorktrees = new Set<string>();

// Tombstones added outside a committed list removal: the matching incarnation
// may still be present in the committed list, so daemon reads defer to main's
// tombstone filter only while one of these markers is active (CAN-9905).
const uncommittedRemovedWorktrees = new Set<string>();

// Restores a W5 commit scope has staged but not yet applied. Their tombstones
// stay until the decision applies, yet later writes in the same scope must
// treat the rows as restored rather than drop them again (CAN-9905).
const stagedRestoresByScope = new WeakMap<object, Set<string>>();

function stagedRestores(): Set<string> | undefined {
  let scope: object | undefined;
  try {
    scope = currentW5CommitScope();
  } catch {
    // A finished scope stages nothing more.
    return undefined;
  }
  return scope ? stagedRestoresByScope.get(scope) : undefined;
}

/** Whether `key` is tombstoned for the current context's reads and writes. */
function isRemovalTombstoned(key: string): boolean {
  return recentlyRemovedWorktrees.has(key) && !stagedRestores()?.has(key);
}

/**
 * Stages the restore of `keys` and returns the callback that lifts their
 * tombstones. The writer runs it once its decision applies (right away when
 * unscoped); a refused scope never runs it, so the rows stay removed. A later
 * removal in the same scope cancels the lift for its row.
 */
function stageRestoredTombstoneLift(keys: readonly string[]): () => void {
  let scope: object | undefined;
  try {
    scope = currentW5CommitScope();
  } catch {
    scope = undefined;
  }
  let staged: Set<string> | undefined;
  if (scope) {
    staged = stagedRestoresByScope.get(scope);
    if (!staged) {
      staged = new Set();
      stagedRestoresByScope.set(scope, staged);
    }
    for (const key of keys) staged.add(key);
  }
  return () => {
    for (const key of keys) {
      if (staged) {
        if (!staged.has(key)) continue;
        staged.delete(key);
      }
      recentlyRemovedWorktrees.delete(key);
      uncommittedRemovedWorktrees.delete(key);
    }
  };
}

export function parseWorktreesFileReconciliationSnapshot(
  content: string,
  workspaceId: string,
): WorktreeData[] | null {
  const read = readWorktreeList(
    { state: 'present', raw: content },
    workspaceId,
  );
  if (read.authority !== 'ok' || !read.complete) return null;
  return read.worktrees;
}

function worktreeRemovalKey(
  workspaceId: string,
  worktreeId: string,
  createdAt: string,
): string {
  return `${workspaceId}/${worktreeId}/${createdAt}`;
}

function markWorktreeRecentlyRemoved(
  workspaceId: string,
  worktreeId: string,
  createdAt: string,
): void {
  markWorktreeRecentlyRemovedAt(workspaceId, worktreeId, createdAt);
}

export function markWorkspaceWorktreeRecentlyRemoved(
  workspaceId: string,
  worktreeId: string,
  createdAt: string,
): void {
  markWorktreeRecentlyRemovedAt(workspaceId, worktreeId, createdAt);
}

/**
 * Whether this process removed the worktree from the list (an archive or a
 * deletion without retention). Without `createdAt`, any incarnation counts.
 */
export function isWorkspaceWorktreeRecentlyRemoved(
  workspaceId: string,
  worktreeId: string,
  createdAt?: string,
): boolean {
  if (createdAt !== undefined) {
    return isRemovalTombstoned(
      worktreeRemovalKey(workspaceId, worktreeId, createdAt),
    );
  }
  const prefix = worktreeRemovalKey(workspaceId, worktreeId, '');
  return Array.from(recentlyRemovedWorktrees).some(
    (key) => key.startsWith(prefix) && isRemovalTombstoned(key),
  );
}

/**
 * Whether this process holds any uncommitted removal tombstones for
 * `workspaceId` whose matching incarnation may still be present in the
 * committed disk list. Ordinary committed removals stay in
 * `recentlyRemovedWorktrees` for stale renderer saves without disabling daemon
 * reads (CAN-9905).
 */
export function hasRecentlyRemovedWorktrees(workspaceId: string): boolean {
  const prefix = `${workspaceId}/`;
  return Array.from(uncommittedRemovedWorktrees).some((key) =>
    key.startsWith(prefix),
  );
}

function pruneUncommittedRemovedWorktrees(
  workspaceId: string,
  persistedWorktrees: readonly WorktreeData[],
): void {
  const prefix = `${workspaceId}/`;
  const presentKeys = new Set(
    persistedWorktrees.map((worktree) =>
      worktreeRemovalKey(workspaceId, worktree.uuid, worktree.createdAt),
    ),
  );
  for (const key of uncommittedRemovedWorktrees) {
    if (key.startsWith(prefix) && !presentKeys.has(key)) {
      uncommittedRemovedWorktrees.delete(key);
    }
  }
}

/** @internal - exposed for testing only */
export const workspacePersistenceTestExports: {
  markWorktreeRecentlyRemoved: typeof markWorktreeRecentlyRemoved;
} = {
  markWorktreeRecentlyRemoved,
};

function markWorktreeRecentlyRemovedAt(
  workspaceId: string,
  worktreeId: string,
  createdAt: string,
  committedRemoval = false,
): void {
  const key = worktreeRemovalKey(workspaceId, worktreeId, createdAt);
  // A removal after a staged restore in the same scope keeps the tombstone.
  stagedRestores()?.delete(key);
  if (!recentlyRemovedWorktrees.has(key)) {
    recentlyRemovedWorktrees.add(key);
    // A refused W5 decision keeps the row, so its tombstone must not outlive it.
    onW5Abort(() => recentlyRemovedWorktrees.delete(key));
  }
  if (committedRemoval) {
    if (uncommittedRemovedWorktrees.delete(key)) {
      onW5Abort(() => uncommittedRemovedWorktrees.add(key));
    }
  } else if (!uncommittedRemovedWorktrees.has(key)) {
    uncommittedRemovedWorktrees.add(key);
    onW5Abort(() => uncommittedRemovedWorktrees.delete(key));
  }
}

function filterRecentlyRemovedWorktrees(
  workspaceId: string,
  worktrees: WorktreeData[],
): WorktreeData[] {
  let changed = false;
  const filtered = worktrees.filter((worktree) => {
    const removed = isRemovalTombstoned(
      worktreeRemovalKey(workspaceId, worktree.uuid, worktree.createdAt),
    );
    if (removed) {
      changed = true;
    }
    return !removed;
  });
  return changed ? filtered : worktrees;
}

async function withWorktreeFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  readOnly = false,
  onLockHeld?: (elapsedMs: number) => void,
): Promise<T> {
  return withW5RepositoryLock(
    { kind: 'list', path: filePath },
    onLockHeld
      ? async (): Promise<T> => {
          const startedAt = performance.now();
          try {
            return await fn();
          } finally {
            onLockHeld(performance.now() - startedAt);
          }
        }
      : fn,
    { readOnly },
  );
}

/** Removes only the two W5 records; directory cleanup belongs to the caller. */
export function removeWorkspaceRecords(
  workspaceId: string,
  options?: { deferPluginDefaultsRefresh?: true },
): Promise<void> {
  const removalCommit: W5CommitOptions = {
    operation: 'w5.workspace_records.remove',
  };
  return withStorageAdmission(
    [WORKSPACE_MANIFEST_STORAGE, WORKTREE_LIST_STORAGE],
    () =>
      serializeWorkspaceConfig(workspaceId, () =>
        withWorktreeFileLock(w5RecordReadPaths.worktrees(workspaceId), () =>
          withW5Commit(removalCommit, async () => {
            const manifest = await desktopW5FileStore.read(
              w5RecordReadPaths.manifest(workspaceId),
            );
            const list = await desktopW5FileStore.read(
              w5RecordReadPaths.worktrees(workspaceId),
            );
            if (manifest.state === 'unreadable')
              throw new WorkspaceConfigUnreadableError(manifest.error);
            if (list.state === 'unreadable')
              throw new WorktreeRegistryUnreadableError(list.error);
            await workspaceManifestRepository.remove(workspaceId);
            await worktreeListRepository.remove(workspaceId);
            await afterW5Apply(() => {
              if (!options?.deferPluginDefaultsRefresh)
                projectPluginDefaultsWritten({
                  configPath: w5RecordReadPaths.manifest(workspaceId),
                  workspaceId,
                  layerChanged: manifest.state === 'present',
                });
            });
          }),
        ),
      ),
  );
}

/**
 * Authority of a worktree list read: `partial` when the list was readable but
 * rows this version cannot read were left out, so an id missing from it is
 * not proof that the worktree is gone (CAN-3803).
 */
export type WorktreeListAuthority = PersistedFileAuthority | 'partial';

/** Why `read` failed, so a refusal can name it (CAN-5531). */
function readError(read: WorktreeListRead): Error | undefined {
  return read.authority === 'unreadable' ? read.error : undefined;
}

/** One locked read: its rows and authority, plus the read a write reuses. */
async function readWorkspaceWorktreesFileDetailed(
  workspaceId: string,
): Promise<{
  worktrees: WorktreeData[];
  authority: WorktreeListAuthority;
  read: WorktreeListRead;
}> {
  const read = await worktreeListRepository.read(workspaceId);
  return read.authority === 'ok'
    ? {
        worktrees: read.worktrees,
        authority: read.complete ? 'ok' : 'partial',
        read,
      }
    : { worktrees: [], authority: read.authority, read };
}

function writeWorkspaceWorktreesFile(
  ...args: Parameters<typeof writeAdmittedWorktreesFile>
): Promise<WorktreeData[]> {
  // Before the group pre-write, so a refusal needs no rollback.
  return withStorageAdmission([WORKTREE_LIST_STORAGE], () =>
    writeAdmittedWorktreesFile(...args),
  );
}

async function bindNewWorktreeIncarnations(
  workspaceId: string,
  current: readonly WorktreeData[],
  next: readonly WorktreeData[],
  enabled: boolean | undefined,
  admitted: WorktreeSandboxAdmission | undefined,
): Promise<void> {
  if (
    enabled === false ||
    next.every((row, index) => {
      const prior = current[index];
      return prior?.uuid === row.uuid && prior.createdAt === row.createdAt;
    })
  )
    return;
  const existing = new Map(current.map((row) => [row.uuid, row.createdAt]));
  const added = next.filter(
    (row) =>
      existing.get(row.uuid) !== row.createdAt && !admitted?.(workspaceId, row),
  );
  if (added.length === 0) return;
  const dataRoot = getDataDir();
  if (!(enabled ?? (await readDesktopLocalSandboxEnabled(dataRoot)))) return;
  const store = createDesktopLocalSandboxStore(dataRoot);
  for (const row of added)
    await runWithCapturedWorktreeKeys(
      captureWorktreeKeys(workspaceId, row),
      () => bindWorktreeIncarnation(store, workspaceId, row),
    );
}

async function bindWorktreeIncarnation(
  store: ReturnType<typeof createDesktopLocalSandboxStore>,
  workspaceId: string,
  { uuid, createdAt }: Pick<WorktreeData, 'uuid' | 'createdAt'>,
): Promise<void> {
  await store.trusted.bindOwner(
    {
      kind: 'worktree',
      projectId: workspaceId,
      worktreeId: uuid,
      worktreeCreatedAt: createdAt,
      ownerId: uuid,
    },
    getWorkspaceWorktreeDir(workspaceId, uuid),
  );
}

export async function admitWorktreeBeforeCheckout(
  workspaceId: string,
  id: string,
  createdAt: string,
): Promise<WorktreeSandboxAdmission> {
  const dataRoot = getDataDir();
  if (await readDesktopLocalSandboxEnabled(dataRoot))
    await bindWorktreeIncarnation(
      createDesktopLocalSandboxStore(dataRoot),
      workspaceId,
      { uuid: id, createdAt },
    );
  return (targetId, row) =>
    targetId === workspaceId && row.uuid === id && row.createdAt === createdAt;
}

async function writeAdmittedWorktreesFile(
  workspaceId: string,
  worktrees: WorktreeData[],
  options?: WorktreeRegistryWriteOptions,
  /** The read this write is built from, made under the same lock. */
  previousRead?: WorktreeListRead,
): Promise<WorktreeData[]> {
  if (options?.sidebarItemGroupId && !worktreeRegistryReconciler)
    throw new Error('Sidebar item group service is not initialized');
  // Every write is built from a read of the list under this lock; rewriting
  // one that could not be read would drop its rows (CAN-3803).
  const previous =
    previousRead ?? (await worktreeListRepository.read(workspaceId));
  if (previous.authority === 'unreadable')
    throw new WorktreeRegistryUnreadableError(previous.error);
  let reconciliation:
    | SidebarGroupRegistryReconciliation<WorktreeData>
    | undefined;
  if (worktreeRegistryReconciler) {
    reconciliation = await worktreeRegistryReconciler(
      workspaceId,
      previous.authority === 'ok' ? previous.worktrees : [],
      worktrees,
      options,
      previous.authority === 'ok' ? previous.unreadableRowIds : [],
    );
    worktrees = reconciliation.rows;
  }
  await bindNewWorktreeIncarnations(
    workspaceId,
    previous.authority === 'ok' ? previous.worktrees : [],
    worktrees,
    options?.localSandboxEnabled,
    options?.sandboxAdmission,
  );
  // Browser retirement and other registry readers do not take this writer's
  // in-process lock. Never expose a truncated or partially written registry.
  let prepared = false;
  const commit = options?.w5Commit;
  // Unscoped replace can decide internally; nested scopes decide after we return.
  let scopedDecisionNotSubmitted = Boolean(commit);
  let serialized: string;
  try {
    options?.beforeWrite?.();
    await reconciliation?.beforeWrite?.();
    prepared = true;
    const replaceWorktreeList = (): Promise<string> =>
      worktreeListRepository.replace(workspaceId, worktrees, previous);
    serialized = commit
      ? await withW5Commit(
          {
            ...commit,
            beforeDecision: () => {
              commit.beforeDecision?.();
              scopedDecisionNotSubmitted = false;
            },
          },
          replaceWorktreeList,
        )
      : await replaceWorktreeList();
  } catch (error) {
    // Transport failure can follow application. Keep intent until the owner
    // can reconcile it; only a proven no-effect refusal permits rollback.
    const refused = scopedDecisionNotSubmitted || isDefiniteW5Refusal(error);
    if (prepared && refused && reconciliation?.rollback) {
      try {
        await reconciliation.rollback();
      } catch (rollbackError) {
        throw Object.assign(
          new Error('Registry write and group rollback failed'),
          { errors: [error, rollbackError] },
        );
      }
    }
    throw error;
  }
  // Group reconciliation writes a snapshot taken under the list lock, so it
  // must finish before that lock is released to a concurrent group change.
  const reconcileAfterWrite = reconciliation?.afterWrite;
  await afterW5Apply(async (): Promise<void> => {
    options?.afterApply?.();
    pruneUncommittedRemovedWorktrees(workspaceId, worktrees);
    if (!reconcileAfterWrite) return;
    try {
      await reconcileAfterWrite();
    } catch (error) {
      scheduleDesktopStructureChanged(
        'structural.workspace-persistence.worktrees',
      );
      throw error;
    }
  });
  await afterW5Commit(async (): Promise<void> => {
    // Every durable worktree-list mutation (create/archive/update/reorder,
    // desktop- or portal-initiated) funnels through this writer, so this is the
    // one shared point that keeps a connected portal session current (CAN-1304).
    await runWorktreeListAfterWriteEffects(
      workspaceId,
      previous.authority === 'ok'
        ? previous.worktrees.map((row) => ({
            id: row.uuid,
            setupPhase: row.setupPhase,
          }))
        : [],
      worktrees.map((row) => ({
        id: row.uuid,
        setupPhase: row.setupPhase,
      })),
      options?.afterWrite,
    );
  });
  // Return the identity that this write actually recorded, including initial
  // replicas. No second disk read or raw replica JSON reaches compatibility callers.
  const committed = parseWorktreeList(serialized, workspaceId);
  if (committed.authority !== 'ok') throw new WorktreeRegistryUnreadableError();
  const committedByIncarnation = new Map(
    committed.worktrees.map((row) => [
      worktreeRemovalKey(workspaceId, row.uuid, row.createdAt),
      row,
    ]),
  );
  return worktrees.map((row) => {
    const persisted = committedByIncarnation.get(
      worktreeRemovalKey(workspaceId, row.uuid, row.createdAt),
    );
    // The write already committed; a row this version cannot read back keeps
    // the caller's values rather than failing the completed write.
    if (!persisted) return { ...row, replica: undefined };
    const persistedRecord: Record<string, unknown> = Object.fromEntries(
      Object.entries(persisted),
    );
    const identity = readWorktreeRowIdentity(workspaceId, 2, persistedRecord);
    return identity === null
      ? { ...row, replica: persisted.replica }
      : { ...row, ...identity, replica: persisted.replica };
  });
}

/** Rows without the `discovery` overlay, which the list never stores. */
function storedWorktreeRows(rows: readonly WorktreeData[]): WorktreeData[] {
  return rows.map(({ discovery: _discovery, ...row }) => {
    void _discovery;
    return row;
  });
}

/**
 * Rows the renderer is shown: rows this process removed stay on disk
 * mid-session but are never delivered, including ones removed after a
 * delivery. The JSON form makes a key holding `undefined` match its absence.
 */
function comparableWorktreeRows(
  workspaceId: string,
  rows: readonly WorktreeData[],
): unknown {
  const shown = storedWorktreeRows(
    filterRecentlyRemovedWorktrees(workspaceId, Array.from(rows)),
  );
  const comparable: unknown = JSON.parse(JSON.stringify(shown));
  return comparable;
}

/**
 * Whether worktrees.json content holds the rows a projects load delivered.
 * Absent or unreadable content holds no rows; a partial list holds its
 * readable rows.
 */
export function worktreesContentHoldsRows(
  workspaceId: string,
  content: string | null,
  delivered: readonly WorktreeData[],
): boolean {
  const expected = comparableWorktreeRows(workspaceId, delivered);
  if (content === null) return isDeepStrictEqual(expected, []);
  const read = parseWorktreeList(content, workspaceId);
  return (
    read.authority === 'ok' &&
    isDeepStrictEqual(
      comparableWorktreeRows(workspaceId, read.worktrees),
      expected,
    )
  );
}

export async function readWorkspaceConfig(
  workspaceId: string,
): Promise<WorkspaceConfigFile> {
  return (await readWorkspaceConfigDetailed(workspaceId)).config;
}

/** {@link readWorkspaceConfig} plus read authority and owner validity. */
export async function readWorkspaceConfigDetailed(
  workspaceId: string,
): Promise<WorkspaceConfigDetail> {
  return (await readWorkspaceConfigState(workspaceId)).detail;
}

/**
 * Reads a code workspace's manifest unless this process already has, so the
 * synchronous checkout path helpers (`getWorkspaceWorktreesRootDir` and the
 * paths built on it) resolve its recorded root. Call it before deriving a
 * checkout path where nothing has read the manifest yet, such as startup
 * recovery. Returns whether the root is known; a missing or unreadable
 * manifest leaves `worktrees/` and is reported once.
 */
export async function loadWorkspaceWorktreeCheckoutRoot(
  workspaceId: string,
): Promise<boolean> {
  if (isWorkspaceWorktreeCheckoutRootKnown(workspaceId)) return true;
  const error = await readWorkspaceConfigState(workspaceId).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (isWorkspaceWorktreeCheckoutRootKnown(workspaceId)) {
    unknownCheckoutRootsLogged.delete(workspaceId);
    return true;
  }
  if (!unknownCheckoutRootsLogged.has(workspaceId)) {
    unknownCheckoutRootsLogged.add(workspaceId);
    logMainProcessWarn(
      'Project checkout root unknown: its manifest is missing or unreadable.',
      { workspaceId, error },
    );
  }
  return false;
}

/** Projects whose unknown checkout root this process already reported. */
const unknownCheckoutRootsLogged = new Set<string>();

/**
 * {@link getWorkspaceWorktreeDir} after {@link loadWorkspaceWorktreeCheckoutRoot},
 * for async callers that may run before anything read the manifest. When the
 * manifest can't name the root, the checkout is looked for under both roots,
 * so a caller deciding whether it exists doesn't miss one under
 * `worktrees.noindex/`.
 */
export async function resolveWorkspaceWorktreeDir(
  workspaceId: string,
  worktreeId: string,
): Promise<string> {
  if (await loadWorkspaceWorktreeCheckoutRoot(workspaceId))
    return getWorkspaceWorktreeDir(workspaceId, worktreeId);
  // Unknown root: the helper resolves `worktrees/`.
  const legacy = getWorkspaceWorktreeDir(workspaceId, worktreeId);
  const spotlightExcluded = join(
    getWorkspaceDir(workspaceId),
    SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR,
    worktreeCheckoutName(workspaceId, worktreeId),
  );
  // Only a proven absence counts, as at first write. When both roots hold
  // the id, or neither does, the helper's `worktrees/` path stands.
  return (await entryPresent(spotlightExcluded)) &&
    !(await entryPresent(legacy))
    ? spotlightExcluded
    : legacy;
}

/** The normalized config together with the manifest read it came from. */
const cachedWorkspaceConfig = createW5ImageReadCache<{
  detail: WorkspaceConfigDetail;
  manifest: WorkspaceManifestRead;
}>();

async function readWorkspaceConfigState(workspaceId: string): Promise<{
  detail: WorkspaceConfigDetail;
  manifest: WorkspaceManifestRead;
}> {
  const { detail, manifest } = await cachedWorkspaceConfig(
    w5RecordReadPaths.manifest(workspaceId),
    async () => {
      const manifest = await workspaceManifestRepository.read(workspaceId);
      return { detail: normalizeWorkspaceConfig(manifest), manifest };
    },
  );
  if (detail.authority === 'ok')
    rememberWorkspaceWorktreeCheckoutRoot(
      workspaceId,
      detail.config.worktreeCheckoutRoot,
    );
  // Account references can change independently of the W5 image.
  return {
    detail:
      detail.authority === 'ok'
        ? { ...detail, config: await withAccountMcpRefs(detail.config) }
        : detail,
    manifest,
  };
}

/**
 * The project layer a chat's plugin resolution inherits: this workspace's
 * default plugins and the global defaults it turned off. Served from memory
 * after the first read; every write of `workspace.json` invalidates it.
 */
export function readProjectPluginDefaults(
  workspaceId: string,
): Promise<ProjectPluginDefaults> {
  return readThroughProjectPluginDefaults(
    w5RecordReadPaths.manifest(workspaceId),
    async () => {
      const { config, authority } =
        await readWorkspaceConfigDetailed(workspaceId);
      return {
        defaults: {
          defaultPluginSelections: config.defaultPluginSelections,
          disabledGlobalPluginSelections: config.disabledGlobalPluginSelections,
          mcpScopeFills: config.mcpScopeFills,
        },
        cacheable: authority !== 'unreadable',
      };
    },
  );
}

/**
 * Legacy `account:<connectionId>` MCP refs read as `{ serverKey, configId }`.
 * Also rewrites the daemon's settings reply (CAN-9912); it reads nothing else.
 */
export async function withAccountMcpRefs(
  config: WorkspaceConfigFile,
): Promise<WorkspaceConfigFile> {
  try {
    const [defaultPluginSelections, disabledGlobalPluginSelections] =
      await settleAll([
        normalizeAccountMcpSelections(
          config.defaultPluginSelections,
          undefined,
          ACCOUNT_MCP_REF_LOADER_WAIT,
        ),
        normalizeAccountMcpTombstones(
          config.disabledGlobalPluginSelections,
          ACCOUNT_MCP_REF_LOADER_WAIT,
        ),
      ]);
    return {
      ...config,
      defaultPluginSelections,
      disabledGlobalPluginSelections,
    };
  } catch {
    return config;
  }
}

/**
 * How a config write treats `owner` and `ownershipTransfer`. Ownership is
 * main-owned (CAN-3415): an ordinary write — a sidebar save from a renderer
 * that has not reloaded yet, or any read-modify-write that started before a
 * conversion — keeps what an authoritative read of `workspace.json` holds, so
 * it can never undo a conversion or a move back. Only code that binds a
 * workspace passes `replace`; a missing file takes the caller's values either
 * way, as a new workspace must. No write replaces an unreadable file
 * (CAN-3563): it is refused with {@link WorkspaceConfigUnreadableError}.
 */
export type WorkspaceConfigOwnershipWrite = 'preserve' | 'replace';

export async function writeWorkspaceConfig(
  workspaceId: string,
  config: WorkspaceConfigFile,
  options?: { ownership?: WorkspaceConfigOwnershipWrite },
): Promise<void> {
  await serializeWorkspaceConfig(workspaceId, () =>
    writeWorkspaceConfigSerialized(
      workspaceId,
      config,
      options?.ownership ?? 'preserve',
    ),
  );
}

/**
 * Bind inherited organization hooks inside the existing owner/config write
 * queue. Returns the owner the hooks were bound under so overlay filtering
 * cannot disagree with a concurrent ownership change.
 */
export async function ensureOrganizationSourceHookBindings(args: {
  workspaceId: string;
  source: HookOverrides | undefined;
  local: HookOverrides | undefined;
  owner: WorkspaceOwnerBinding | undefined;
  repoId?: string;
}): Promise<{
  hooks: HookOverrides | undefined;
  owner: WorkspaceOwnerBinding | undefined;
}> {
  const unchanged = { hooks: args.local, owner: args.owner };
  if (
    !args.owner ||
    addOrganizationSourceHookBindings(
      args.source,
      args.local,
      args.owner.organizationId,
    ) === args.local
  )
    return unchanged;
  if (!organizationProjectsAvailable()) return unchanged;
  let result = unchanged;
  await serializeWorkspaceConfig(args.workspaceId, async (): Promise<void> => {
    const detail = await readWorkspaceConfigDetailed(args.workspaceId);
    if (detail.authority !== 'ok' || detail.ownerMalformed) return;
    const config = detail.config;
    const scope =
      args.repoId === undefined
        ? config
        : config.repos.find((repo) => repo.id === args.repoId);
    if (!scope) return;
    result = { hooks: scope.hooks, owner: config.owner };
    if (!config.owner) return;
    const bound = addOrganizationSourceHookBindings(
      args.source,
      scope.hooks,
      config.owner.organizationId,
    );
    if (bound === scope.hooks) return;
    result = { hooks: bound, owner: config.owner };
    // A query's read view refuses writes; the binding is written as it closes.
    if (
      deferUntilW5ReadViewCloses(() =>
        ensureOrganizationSourceHookBindings(args),
      )
    )
      return;
    scope.hooks = bound;
    await writeWorkspaceConfigSerialized(args.workspaceId, config, 'preserve');
  });
  return result;
}

export interface WorkspaceOwnership {
  detachedOwner?: WorkspaceDetachedOwner;
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
}

export type WorkspaceOwnershipRead =
  | ({
      authority: 'ok';
      type: WorkspaceConfigFile['type'];
    } & WorkspaceOwnership)
  | { authority: 'absent' | 'unreadable' };

/**
 * Authoritative ownership of one workspace. A malformed owner is reported as
 * unreadable rather than Personal: converting over it would overwrite a
 * binding nobody can read.
 */
export async function readWorkspaceOwnership(
  workspaceId: string,
): Promise<WorkspaceOwnershipRead> {
  const detail = await readWorkspaceConfigDetailed(workspaceId);
  if (detail.authority !== 'ok') return { authority: detail.authority };
  if (detail.ownerMalformed) return { authority: 'unreadable' };
  return {
    authority: 'ok',
    type: detail.config.type,
    owner: detail.config.owner,
    ownershipTransfer: detail.config.ownershipTransfer,
    detachedOwner: detail.config.detachedOwner,
  };
}

export type WorkspaceOwnershipUpdate =
  | 'written'
  | 'declined'
  | 'absent'
  | 'unreadable';

/**
 * The single writer of an existing workspace's ownership (CAN-3415). `update`
 * sees the authoritative current ownership inside the per-workspace write
 * queue and returns the replacement, or `null` to leave the file alone, so a
 * caller's precondition and its write cannot be separated by another writer.
 * Everything else in `workspace.json` is kept.
 */
export async function updateWorkspaceOwnership(
  workspaceId: string,
  update: (
    current: Extract<WorkspaceOwnershipRead, { authority: 'ok' }>,
  ) => WorkspaceOwnership | null,
): Promise<WorkspaceOwnershipUpdate> {
  const outcome: { value: WorkspaceOwnershipUpdate } = { value: 'unreadable' };
  await serializeWorkspaceConfig(workspaceId, async (): Promise<void> => {
    const detail = await readWorkspaceConfigDetailed(workspaceId);
    if (detail.authority === 'absent') {
      outcome.value = 'absent';
      return;
    }
    if (detail.authority !== 'ok' || detail.ownerMalformed) return;
    const next = update({
      authority: 'ok',
      type: detail.config.type,
      owner: detail.config.owner,
      ownershipTransfer: detail.config.ownershipTransfer,
      detachedOwner: detail.config.detachedOwner,
    });
    if (next === null) {
      outcome.value = 'declined';
      return;
    }
    await writeWorkspaceConfigSerialized(
      workspaceId,
      {
        ...detail.config,
        owner: next.owner,
        ownershipTransfer: next.ownershipTransfer,
        ...(Object.prototype.hasOwnProperty.call(next, 'detachedOwner')
          ? { detachedOwner: next.detachedOwner }
          : {}),
      },
      'replace',
    );
    outcome.value = 'written';
  });
  return outcome.value;
}

/**
 * The single writer of a workspace's `cloudBinding` (CAN-5190). `decide` sees
 * the authoritative manifest inside the per-workspace write queue and returns
 * the replacement binding (`undefined` removes it), or `null` to leave the
 * file alone. Only that key changes: the rest of the stored document is
 * written back as read. A missing manifest is never created.
 */
export async function updateWorkspaceCloudBinding(
  workspaceId: string,
  decide: WorkspaceCloudBindingCompare,
): Promise<WorkspaceOwnershipUpdate> {
  const outcome: { value: WorkspaceOwnershipUpdate } = {
    value: 'unreadable',
  };
  await serializeWorkspaceConfig(workspaceId, async (): Promise<void> => {
    const { detail, manifest } = await readWorkspaceConfigState(workspaceId);
    if (manifest.authority === 'absent') {
      outcome.value = 'absent';
      return;
    }
    if (
      manifest.authority !== 'ok' ||
      detail.authority !== 'ok' ||
      detail.ownerMalformed
    )
      return;
    const next = decide({
      type: detail.config.type,
      owner: detail.config.owner,
      personalCatalogId: detail.config.personalCatalogId,
      temporary: detail.config.temporary === true,
      cloudBinding: detail.config.cloudBinding,
      suppressedRepoIds: detail.config.suppressedRepoIds ?? [],
    });
    if (next === null) {
      outcome.value = 'declined';
      return;
    }
    const suppressed = next.suppressedRepoIds;
    const document = Object.fromEntries(
      Object.entries(manifest.document).filter(
        ([key]) =>
          key !== 'cloudBinding' &&
          (suppressed === undefined || key !== 'suppressedRepoIds'),
      ),
    );
    if (next.cloudBinding !== undefined)
      document.cloudBinding = CloudProjectBindingSchema.parse(
        next.cloudBinding,
      );
    if (suppressed !== undefined && suppressed.length > 0)
      document.suppressedRepoIds = [...suppressed];
    await workspaceManifestRepository.replaceDocument(
      workspaceId,
      document,
      manifest,
    );
    await recordWorkspaceOwnerChange(workspaceId, manifest, document.owner);
    outcome.value = 'written';
  });
  if (outcome.value === 'written')
    notifyWorkspaceMemoryBindingChanged(workspaceId);
  return outcome.value;
}

export async function ensurePersonalCatalogId(
  workspaceId: string,
  allowed: () => Promise<boolean>,
): Promise<string | undefined> {
  let id: string | undefined;
  await serializeWorkspaceConfig(workspaceId, async (): Promise<void> => {
    const detail = await readWorkspaceConfigDetailed(workspaceId);
    if (
      detail.authority !== 'ok' ||
      detail.ownerMalformed ||
      detail.config.owner ||
      detail.config.temporary
    )
      return;
    if (!(await allowed())) return;
    id = detail.config.personalCatalogId;
    if (id) return;
    id = randomUUID();
    await writeWorkspaceConfigSerialized(
      workspaceId,
      { ...detail.config, personalCatalogId: id },
      'preserve',
    );
  });
  return id;
}

function serializeWorkspaceConfig<T>(
  workspaceId: string,
  work: () => Promise<T>,
): Promise<T> {
  return workspaceManifestRepository.serialize(workspaceId, work);
}

/** Refuses a write over an unreadable `workspace.json` (CAN-3563). */
async function refuseUnreadableWorkspaceConfig(
  manifest: WorkspaceManifestRead,
): Promise<never> {
  const cause =
    manifest.authority === 'unreadable' ? manifest.error : undefined;
  // An unreachable authority never showed the file unreadable (CAN-5542).
  if (!(cause instanceof W5AuthorityUnreachableError))
    await recordWorkspaceConfigWriteRefused();
  throw new WorkspaceConfigUnreadableError(cause);
}

async function recordWorkspaceConfigWriteRefused(): Promise<void> {
  try {
    const { getObservabilityService } = await import('../observability');
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'workspace_config_write_refused',
      reason: 'unreadable',
    });
  } catch {
    // Diagnostics are best effort; the refusal itself protects the config.
  }
}

/** What {@link updateWorkspaceConfig} read, inside its write queue. */
export interface WorkspaceConfigUpdateRead {
  /** `absent` means the config passed to `update` is the default one. */
  authority: 'ok' | 'absent';
  ownerMalformed: boolean;
  memoryMalformed: boolean;
}

/**
 * The guarded read-modify-write of one workspace's `workspace.json`. Reads
 * the file inside the per-workspace write queue, lets `update` change that
 * config in place (throw to abort), and writes it back, so no other writer
 * can land between the read and the write. Fields `update` leaves alone keep
 * their on-disk values.
 *
 * The plain reader falls back to a default config with no repositories when
 * the file cannot be read (truncated, corrupt, permission denied, or an I/O
 * error such as EMFILE). Writing that default back would erase the project's
 * repositories and settings (CAN-3563), so an unreadable file is left as it
 * is and the update is refused with {@link WorkspaceConfigUnreadableError}.
 * An absent file still reads as the default config; `update` sees which one
 * it got in its second argument, so a typed command can refuse to create a
 * manifest or to write over a malformed owner or memory policy.
 */
export async function updateWorkspaceConfig<T>(
  workspaceId: string,
  update: (
    config: WorkspaceConfigFile,
    read: WorkspaceConfigUpdateRead,
  ) => T | Promise<T>,
  options?: {
    ownership?: WorkspaceConfigOwnershipWrite;
    /**
     * Decides from `update`'s result whether to write; omitted, the update
     * is always written. Lets a sweep that changed nothing leave the file,
     * and a missing workspace, untouched.
     */
    shouldWrite?: (result: T) => boolean;
    /**
     * Commit against the manifest `update` was given, not a later read: a
     * change landed in between refuses the write as stale, for the caller's
     * retry to apply again, instead of being overwritten.
     */
    commitAgainstRead?: boolean;
  },
): Promise<T> {
  return serializeWorkspaceConfig(workspaceId, async (): Promise<T> => {
    const { detail, manifest } = await readWorkspaceConfigState(workspaceId);
    const { config, authority, ownerMalformed, memoryMalformed } = detail;
    if (authority === 'unreadable')
      return refuseUnreadableWorkspaceConfig(manifest);
    const result = await update(config, {
      authority,
      ownerMalformed,
      memoryMalformed,
    });
    if (options?.shouldWrite && !options.shouldWrite(result)) return result;
    await writeWorkspaceConfigSerialized(
      workspaceId,
      config,
      options?.ownership ?? 'preserve',
      options?.commitAgainstRead === true ? manifest : undefined,
    );
    return result;
  });
}
type ProjectPluginDefaultsChangeHandler = (
  workspaceId: string,
  previousDefaults: ChatTabPluginSelections | undefined,
  previousProjectTombstones: PluginSelectionTombstones | undefined,
) => Promise<void>;

let beforeProjectPluginDefaultsChange:
  | ProjectPluginDefaultsChangeHandler
  | undefined;

export const PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED =
  "Couldn't change this project's default plugins because some of its chats couldn't be updated first. Try again.";

/**
 * Registers the work that must finish before a workspace's
 * `defaultPluginSelections` change on disk (the one-time chat normalization
 * against the defaults being replaced). The handler runs inside this
 * workspace's config write chain, so it must never write this workspace's
 * config itself.
 */
export function setBeforeProjectPluginDefaultsChangeHandler(
  handler: ProjectPluginDefaultsChangeHandler | undefined,
): void {
  beforeProjectPluginDefaultsChange = handler;
}

/**
 * Runs the registered pre-decision chat normalization before a workspace's
 * `defaultPluginSelections` change on disk, preserving its friendly failure
 * and diagnostics (used both by in-process manifest writes and by
 * daemon-routed Cowork settings saves).
 */
export async function runBeforeProjectPluginDefaultsChange(
  workspaceId: string,
  previousDefaults: ChatTabPluginSelections | undefined,
  previousProjectTombstones: PluginSelectionTombstones | undefined,
): Promise<void> {
  try {
    await inMcpRefRewritePhase('normalization', async () =>
      beforeProjectPluginDefaultsChange?.(
        workspaceId,
        previousDefaults,
        previousProjectTombstones,
      ),
    );
  } catch (error) {
    logMainProcessWarn(
      '[workspace-persistence] project default normalization failed',
      { workspaceId, error },
    );
    throw recordMcpRefRewriteFailure(
      new Error(PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED),
      'normalization',
    );
  }
}

/**
 * CAN-9911: main's read of a project whose stored defaults hold a legacy
 * `account:` ref main resolves, with the defaults it resolves them to (as
 * main's own write saves them); null otherwise. A daemon below useHere
 * revision 2 cannot resolve these refs, so main decides a recommended
 * connector's add on this read (compatibility debt until CAN-10573; a newer
 * daemon resolves them itself, CAN-10590).
 */
export async function legacyAccountResolvedView(workspaceId: string): Promise<{
  readonly config: WorkspaceConfigFile;
  readonly resolved: ChatTabPluginSelections;
} | null> {
  const { detail, manifest } = await readWorkspaceConfigState(workspaceId);
  if (manifest.authority !== 'ok' || detail.authority !== 'ok') return null;
  const stored = normalizePluginSelections(
    manifest.document.defaultPluginSelections,
  );
  if (!hasLegacyAccountMcpRefs(stored)) return null;
  const resolved = normalizePluginSelections(
    detail.config.defaultPluginSelections,
  );
  return pluginSelectionsEqual(resolved, stored)
    ? null
    : { config: detail.config, resolved };
}

/**
 * The preimage for saving `next`, refused unless the captured view still
 * decides it (`decide`): the owner, the person's accounts and the defaults
 * are unchanged since main read them, so the save never restores defaults
 * another writer changed, nor writes where the add would now skip (CAN-9911).
 * Only for a daemon below useHere revision 2 (compatibility debt until
 * CAN-10573, CAN-10590).
 */
export function prepareDaemonLegacyAccountSave(
  workspaceId: string,
  decide: (config: WorkspaceConfigFile) => ChatTabPluginSelections | null,
  next: ChatTabPluginSelections,
): Promise<string> {
  return prepareDaemonPluginDefaultsSave(workspaceId, (config) => {
    const decided = decide(config);
    if (decided === null || !pluginSelectionsEqual(decided, next))
      throw new CanopyOperationError({
        kind: 'conflict',
        message: 'Stale.',
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      });
    return next;
  });
}

/**
 * Preserve the existing account-ref canonicalization before a settings save.
 * Sent only to a daemon that doesn't resolve legacy account refs itself
 * (compatibility debt until CAN-10573, CAN-10590). The refs resolve only for
 * `accountId`, the account the save started under; otherwise they're kept.
 */
export function normalizeWorkspacePluginDefaultsForSave(
  selections: ChatTabPluginSelections,
  accountId: string | null,
): Promise<ChatTabPluginSelections> {
  return normalizeAccountMcpSelections(
    normalizePluginSelections(selections),
    undefined,
    { ...ACCOUNT_MCP_REF_LOADER_WAIT, accountId },
  );
}

/**
 * A `prepareDaemonPluginDefaultsSave` decision that normalizes the project's
 * chats whatever the defaults become: the daemon resolves legacy account refs
 * main can't predict (CAN-10590).
 */
export const NORMALIZE_PROJECT_CHATS = 'normalize-project-chats';

/**
 * CAN-9912: prepare the legacy-chat effect before a daemon default-plugins
 * decision. The config and raw preimage come from one fresh captured view.
 * Chat writes run after the view closes. The daemon must refuse if anything
 * replaced that preimage while normalization ran; main never saves it here.
 */
export async function prepareDaemonPluginDefaultsSave(
  workspaceId: string,
  /**
   * The defaults the save leaves, (CAN-9911) how the daemon's decision would
   * change this view's config (callback returning null writes nothing and
   * skips normalization; `NORMALIZE_PROJECT_CHATS` always normalizes), or
   * top-level null when the daemon derives the defaults (CAN-9911 T05:
   * always normalize). The callback is also told whether the stored defaults
   * it hashes hold a legacy account ref (CAN-10590): its config has them
   * mapped where main could read the account list.
   */
  change:
    | ChatTabPluginSelections
    | ((
        config: WorkspaceConfigFile,
        stored: { readonly holdsLegacyAccountMcpRefs: boolean },
      ) => ChatTabPluginSelections | typeof NORMALIZE_PROJECT_CHATS | null)
    | null,
  /** The caller's own refusal for a read's cause, before the generic one. */
  refuseUnreadable?: (cause: unknown) => Error | undefined,
): Promise<string> {
  const { detail, manifest } = await runW5ReadView(
    {
      files: [{ kind: 'manifest', workspaceId }],
      discoverWorkspaces: false,
    },
    async (view) => {
      if (view.status !== 'captured')
        throw (
          refuseUnreadable?.(view.error) ?? new WorkspaceConfigUnreadableError()
        );
      return readWorkspaceConfigState(workspaceId);
    },
  );
  if (manifest.authority === 'absent')
    throw new CanopyOperationError({
      kind: 'not_found',
      code: 'core.workspace.notFound',
      message: `Project ${workspaceId} not found.`,
      retry: { kind: 'never' },
    });
  if (manifest.authority === 'unreadable') {
    const refusal = refuseUnreadable?.(manifest.error);
    if (refusal) throw refusal;
  }
  if (manifest.authority !== 'ok' || detail.authority !== 'ok')
    throw new WorkspaceConfigUnreadableError();
  const next =
    typeof change === 'function'
      ? change(detail.config, {
          holdsLegacyAccountMcpRefs: hasLegacyAccountMcpRefs(
            normalizePluginSelections(
              manifest.document.defaultPluginSelections,
            ),
          ),
        })
      : change;
  if (
    change === null ||
    next === NORMALIZE_PROJECT_CHATS ||
    (next !== null &&
      !pluginSelectionsEqual(
        normalizePluginSelections(detail.config.defaultPluginSelections),
        normalizePluginSelections(next),
      ))
  ) {
    await normalizeProjectChatsBeforeDefaultsChange(
      workspaceId,
      detail.config,
      true,
    );
  }
  return createHash('sha256').update(manifest.raw).digest('hex');
}

/** Preserve the existing failure message, warning and normalization phase. */
async function normalizeProjectChatsBeforeDefaultsChange(
  workspaceId: string,
  previous: WorkspaceConfigFile,
  required = false,
): Promise<void> {
  try {
    await inMcpRefRewritePhase('normalization', async () => {
      if (required && !beforeProjectPluginDefaultsChange)
        throw new Error(PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED);
      await beforeProjectPluginDefaultsChange?.(
        workspaceId,
        previous.defaultPluginSelections,
        previous.disabledGlobalPluginSelections,
      );
    });
  } catch (error) {
    logMainProcessWarn(
      '[workspace-persistence] project default normalization failed',
      { workspaceId, error },
    );
    throw recordMcpRefRewriteFailure(
      new Error(PROJECT_PLUGIN_DEFAULTS_NORMALIZATION_FAILED),
      'normalization',
    );
  }
}

function writeWorkspaceConfigSerialized(
  ...args: Parameters<typeof writeAdmittedWorkspaceConfig>
): Promise<void> {
  // Before chat normalization for a defaults change.
  return withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
    writeAdmittedWorkspaceConfig(...args),
  );
}

function sameManifestRead(
  left: WorkspaceManifestRead,
  right: WorkspaceManifestRead,
): boolean {
  if (left.authority !== right.authority) return false;
  return left.authority !== 'ok' || right.authority !== 'ok'
    ? true
    : left.raw === right.raw;
}

async function writeAdmittedWorkspaceConfig(
  workspaceId: string,
  config: WorkspaceConfigFile,
  ownership: WorkspaceConfigOwnershipWrite,
  readFrom?: WorkspaceManifestRead,
): Promise<void> {
  const filePath = w5RecordReadPaths.manifest(workspaceId);
  const { detail: previous, manifest } =
    await readWorkspaceConfigState(workspaceId);
  // Built from an earlier read that another writer has since changed: never
  // commit (or skip as unchanged) against the newer file; refuse as stale
  // for the caller's retry to apply its change again.
  if (readFrom !== undefined && !sameManifestRead(readFrom, manifest))
    throw new W5FileWriteRefusedError(filePath);
  // An atomic replace needs no read permission, so nothing else stops a
  // write over a file this process cannot read. Whatever the caller built,
  // it was not built from that file: replacing it would drop every field
  // the caller does not carry, such as `ownershipTransfer` (CAN-3563).
  if (previous.authority === 'unreadable')
    return refuseUnreadableWorkspaceConfig(manifest);
  // A first manifest records where the code workspace's checkouts live;
  // checkouts already in its directory keep their root.
  const worktreeCheckoutRoot =
    previous.authority === 'absent' && config.type !== 'cowork'
      ? await initialWorktreeCheckoutRootIn(
          getWorkspaceDir(workspaceId),
          hostOperatingSystem(),
        )
      : undefined;
  const existing =
    config.personalCatalogId === undefined || ownership === 'preserve'
      ? previous
      : null;
  const ownershipSource =
    ownership === 'preserve' && existing?.authority === 'ok'
      ? existing.config
      : config;
  const detachedOwner =
    previous.authority === 'ok' &&
    (ownership === 'preserve' ||
      !Object.prototype.hasOwnProperty.call(config, 'detachedOwner'))
      ? previous.config.detachedOwner
      : config.detachedOwner;
  const owner = normalizeWorkspaceOwner(ownershipSource.owner);
  const owned = ownedPluginDefaults(
    config.defaultPluginSelections === undefined
      ? undefined
      : await normalizeAccountMcpSelections(
          normalizePluginSelections(config.defaultPluginSelections),
          undefined,
          ACCOUNT_MCP_REF_LOADER_WAIT,
        ),
    // Only a change made to this very read may have changed the fills; any
    // other config may hold older ones.
    readFrom === undefined
      ? previous.config.mcpScopeFills
      : config.mcpScopeFills,
    mcpScopeKeyForOwner(owner),
  );
  const payload: WorkspaceConfigFile = {
    privateMemory: config.privateMemory ?? previous.config.privateMemory,
    privateMemoryManagedBy:
      ownershipSource.owner !== undefined
        ? (config.privateMemoryManagedBy ??
          previous.config.privateMemoryManagedBy)
        : undefined,
    version: 1,
    personalCatalogId:
      config.personalCatalogId ?? existing?.config.personalCatalogId,
    type: config.type,
    repoPath: config.repoPath,
    repos: config.repos.map((repo) => ({
      id: repo.id,
      name: repo.name,
      repoPath: repo.repoPath,
      source: repo.source,
      manifestUrl: repo.manifestUrl,
      scripts: normalizeScriptInputMap(repo.scripts),
      hooks: normalizeHookInputMap(repo.hooks),
    })),
    itemSortMode:
      config.itemSortMode === 'last-updated' ? 'last-updated' : undefined,
    externalPath: config.externalPath,
    cowork: config.type === 'cowork' ? config.cowork : undefined,
    defaultPluginSelections: owned.defaultPluginSelections,
    sharedTemplatePublicationKey: config.sharedTemplatePublicationKey,
    sharedTemplateExternalId: config.sharedTemplateExternalId,
    sharedTemplateContentHash: config.sharedTemplateContentHash,
    installedFromTemplateExternalId: config.installedFromTemplateExternalId,
    installedFromTemplateContentHash: config.installedFromTemplateContentHash,
    seededFromBlueprintExternalId: config.seededFromBlueprintExternalId,
    disabledGlobalPluginSelections: await normalizeAccountMcpTombstones(
      normalizePluginSelectionTombstones(config.disabledGlobalPluginSelections),
      ACCOUNT_MCP_REF_LOADER_WAIT,
    ),
    mcpScopeFills: owned.mcpScopeFills,
    sourceRepoPath: config.sourceRepoPath,
    scripts: normalizeScriptInputMap(config.scripts),
    hooks: normalizeHookInputMap(config.hooks),
    suppressedRepoIds: normalizeSuppressedRepoIds(config.suppressedRepoIds),
    alwaysShow: config.alwaysShow,
    owner,
    detachedOwner: normalizeWorkspaceDetachedOwner(detachedOwner),
    ownershipTransfer: normalizeWorkspaceOwnershipTransfer(
      ownershipSource.ownershipTransfer,
    ),
    recommendedPluginOptOutKeys: normalizeStringList(
      config.recommendedPluginOptOutKeys,
    ),
    temporary:
      config.type === 'multi-repo' && config.temporary === true
        ? true
        : undefined,
    planDetection: normalizeWorkspacePlanDetection(config.planDetection),
    archiveRetentionDays:
      config.archiveRetentionDays === null ||
      (typeof config.archiveRetentionDays === 'number' &&
        Number.isInteger(config.archiveRetentionDays) &&
        config.archiveRetentionDays >= 0 &&
        config.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS)
        ? config.archiveRetentionDays
        : undefined,
    autoArchiveDays:
      config.autoArchiveDays === null ||
      (typeof config.autoArchiveDays === 'number' &&
        Number.isInteger(config.autoArchiveDays) &&
        config.autoArchiveDays >= 1 &&
        config.autoArchiveDays <= MAX_ARCHIVE_RETENTION_DAYS)
        ? config.autoArchiveDays
        : undefined,
    autoArchiveDeleteBranch:
      typeof config.autoArchiveDeleteBranch === 'boolean'
        ? config.autoArchiveDeleteBranch
        : undefined,
    ...(config.startPage === null || isProjectStartPage(config.startPage)
      ? { startPage: config.startPage }
      : {}),
    ...(config.type === 'multi-repo'
      ? {
          temporarySourceWorkspaceIds: normalizeStringList(
            config.temporarySourceWorkspaceIds,
          ),
          temporaryRepoIdentityKeys: normalizeStringList(
            config.temporaryRepoIdentityKeys,
          ),
        }
      : {}),
  };
  const defaultsChanged = !pluginSelectionsEqual(
    normalizePluginSelections(previous.config.defaultPluginSelections),
    normalizePluginSelections(payload.defaultPluginSelections),
  );
  if (defaultsChanged) {
    await normalizeProjectChatsBeforeDefaultsChange(
      workspaceId,
      previous.config,
    );
  }
  const layerChanged =
    defaultsChanged || projectPluginLayerChanged(previous.config, payload);
  try {
    // Sidebar loads and other readers do not take this writer's queue. Never
    // expose a truncated file: a reader would fall back to a default config
    // with no repositories, and a later save would persist it (CAN-3563).
    // Only the first write records the checkout root. It goes last, where
    // every later write keeps it as an unknown field, so neither the desktop
    // nor a hosted manifest edit reorders it.
    await workspaceManifestRepository.replace(
      workspaceId,
      worktreeCheckoutRoot ? { ...payload, worktreeCheckoutRoot } : payload,
      manifest,
    );
    if (previous.authority === 'absent')
      rememberWorkspaceWorktreeCheckoutRoot(workspaceId, worktreeCheckoutRoot);
    await recordWorkspaceOwnerChange(workspaceId, manifest, payload.owner);
  } catch (error) {
    throw recordMcpRefRewriteFailure(error, 'manifestCommit');
  } finally {
    await afterW5Commit(() =>
      projectPluginDefaultsWritten({
        configPath: filePath,
        workspaceId,
        layerChanged,
      }),
    );
  }
}

export async function readWorkspaceWorktrees(
  workspaceId: string,
  options?: { persistRemovalCleanup?: false },
): Promise<WorktreeData[]> {
  return (await readWorkspaceWorktreesDetailed(workspaceId, options)).worktrees;
}

/** {@link readWorkspaceWorktrees} plus the authority of that same read. */
export async function readWorkspaceWorktreesDetailed(
  workspaceId: string,
  /** Revisioned admission must not repair a list before checking its precondition. */
  options?: {
    persistRemovalCleanup?: false;
    /** Durable admission includes tombstoned rows and never persists cleanup. */
    includeRecentlyRemoved?: true;
  },
): Promise<{
  worktrees: WorktreeData[];
  /** Unchanged by removal filtering, which these ids record instead. */
  authority: WorktreeListAuthority;
  /** Rows this process removed that the read left out, when any. */
  recentlyRemovedWorktreeIds?: string[];
  /** The named reason an unreadable list could not be read (CAN-5531, CAN-5542). */
  unserved?: W5NamedUnreadableError;
}> {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
  // A21′: read-repair is effect-free, so a conflicting routed write reruns
  // the locked read (W6g). The commit label stays `w5.worktree_list.write`.
  return runW5PreEffectUnit('internal.repository.write', () =>
    readRepairingWorktrees(workspaceId, filePath, options),
  );
}

function readRepairingWorktrees(
  workspaceId: string,
  filePath: string,
  options:
    | { persistRemovalCleanup?: false; includeRecentlyRemoved?: true }
    | undefined,
): ReturnType<typeof readWorkspaceWorktreesDetailed> {
  const readLocked = async (): ReturnType<
    typeof readWorkspaceWorktreesDetailed
  > => {
    const { worktrees, authority, read } =
      await readWorkspaceWorktreesFileDetailed(workspaceId);
    const unserved = w5NamedUnreadable(readError(read));
    // An unreadable read has no rows to filter, so it keeps its reason below.
    const named = unserved ? { unserved } : {};
    if (options?.includeRecentlyRemoved)
      return { worktrees, authority, ...named };
    const filteredWorktrees = filterRecentlyRemovedWorktrees(
      workspaceId,
      worktrees,
    );
    if (filteredWorktrees === worktrees)
      return { worktrees, authority, ...named };
    if (
      options?.persistRemovalCleanup !== false &&
      // Re-read after closure so cleanup cannot overwrite a newer list.
      !deferUntilW5ReadViewCloses(() =>
        readWorkspaceWorktreesDetailed(workspaceId, options),
      )
    ) {
      await writeWorkspaceWorktreesFile(
        workspaceId,
        filteredWorktrees,
        undefined,
        read,
      );
    }
    const kept = new Set(filteredWorktrees);
    return {
      worktrees: filteredWorktrees,
      authority,
      recentlyRemovedWorktreeIds: worktrees
        .filter((worktree) => !kept.has(worktree))
        .map((worktree) => worktree.uuid),
    };
  };
  return withWorktreeFileLock(
    filePath,
    readLocked,
    options?.persistRemovalCleanup === false ||
      options?.includeRecentlyRemoved === true,
  );
}

/**
 * One read of the committed list that takes no lock and never writes.
 * For backend readers that may run inside another task's lock
 * context (the Ledger lifecycle, CAN-5478). There the locked read waits on a
 * held list, refuses the lock order, or throws once an inherited commit scope
 * has finished.
 */
export async function readWorkspaceWorktreesUnlocked(
  workspaceId: string,
): Promise<{ worktrees: WorktreeData[]; authority: WorktreeListAuthority }> {
  const { worktrees, authority } =
    await readWorkspaceWorktreesFileDetailed(workspaceId);
  return { worktrees, authority };
}

/** Visibility depends on committed rows, without waiting for discovery files. */
export async function hasCommittedWorkspaceWorktrees(
  workspaceId: string,
): Promise<boolean> {
  const list = await worktreeListRepository.readCommitted(workspaceId);
  return list.authority === 'ok' && list.worktrees.length > 0;
}

export async function isWorkspaceWorktreeCurrent(
  workspaceId: string,
  worktreeId: string,
  expectedCreatedAt?: string,
): Promise<boolean> {
  const createdAt = await getWorkspaceWorktreeCreatedAt(
    workspaceId,
    worktreeId,
  );
  if (createdAt === null) {
    return false;
  }
  return expectedCreatedAt === undefined
    ? true
    : createdAt === expectedCreatedAt;
}

export async function getWorkspaceWorktreeCreatedAt(
  workspaceId: string,
  worktreeId: string,
): Promise<string | null> {
  // Reads never write (RR1): removed rows are still filtered, not persisted.
  const worktrees = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  const worktree = worktrees.find((entry) => entry.uuid === worktreeId);
  return worktree?.createdAt ?? null;
}

export async function writeWorkspaceWorktrees(
  workspaceId: string,
  worktrees: WorktreeData[],
): Promise<void> {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
  await withWorktreeFileLock(filePath, async () => {
    const filteredWorktrees = filterRecentlyRemovedWorktrees(
      workspaceId,
      worktrees,
    );
    const current = await readWorkspaceWorktreesFileDetailed(workspaceId);
    const currentWorktrees = filterRecentlyRemovedWorktrees(
      workspaceId,
      current.worktrees,
    );
    const reconciledWorktrees = preserveCanonicalWorktreeOrder(
      filteredWorktrees,
      currentWorktrees,
    );
    const seen = markSavedPipelineResultsSeen(
      preserveMainOwnedWorktreeMetadata(
        workspaceId,
        reconciledWorktrees,
        currentWorktrees,
      ),
      currentWorktrees,
    );
    const badgeReconciledWorktrees = seen.worktrees;
    const worktreesToWrite = badgeReconciledWorktrees.some(
      (worktree) => worktree.setupPhase === 'git-pending',
    )
      ? preservePromotedWorktreePhases(
          badgeReconciledWorktrees,
          currentWorktrees,
        )
      : badgeReconciledWorktrees;
    await writeWorkspaceWorktreesFile(
      workspaceId,
      worktreesToWrite,
      undefined,
      current.read,
    );
    // Announce only what the commit above made durable.
    await afterW5Commit(async (): Promise<void> => {
      // Lazy: a static import pulls script-runner -> resource-monitor ->
      // observability (and session-manager) into every importer of this file.
      const { markForeignPipelineResultsSeen } =
        await import('../services/foreign-activity-sources');
      for (const [worktreeId, newlySeen] of seen.newlySeen) {
        markForeignPipelineResultsSeen(workspaceId, worktreeId, newlySeen);
      }
    });
  });
}

/**
 * Applies each saved row's seen pipeline executions as
 * `internal.worktree.pipelineResults.markSeen` (CAN-3821): the snapshot is
 * diffed against the committed row and the change is applied to that row,
 * in the same write. Returns the newly seen executions per row for the
 * post-commit announcement. The diff is against the committed row, not the
 * snapshot's read, so a stale save can still unmark executions (F4) until
 * the `projects:save` adapter carries the revision it read (CAN-3818).
 */
function markSavedPipelineResultsSeen(
  incomingWorktrees: WorktreeData[],
  currentWorktrees: WorktreeData[],
): { worktrees: WorktreeData[]; newlySeen: Array<[string, string[]]> } {
  const currentById = new Map(
    currentWorktrees.map((worktree) => [worktree.uuid, worktree]),
  );
  const newlySeen: Array<[string, string[]]> = [];
  const worktrees = incomingWorktrees.map((incoming) => {
    const current = currentById.get(incoming.uuid);
    const committed: WorktreeData = { ...incoming };
    if (current?.seenPipelineExecutionIds !== undefined) {
      committed.seenPipelineExecutionIds = current.seenPipelineExecutionIds;
    } else {
      delete committed.seenPipelineExecutionIds;
    }
    const outcome = markWorktreePipelineResultsSeen(
      committed,
      diffWorktreePipelineResultsSeen(current, incoming),
    );
    if (outcome.newlySeen.length > 0) {
      newlySeen.push([incoming.uuid, outcome.newlySeen]);
    }
    return outcome.worktree;
  });
  return { worktrees, newlySeen };
}

/**
 * Metadata persisted by main-process observers or targeted commands survives a
 * wholesale renderer save whose snapshot predates the observer write.
 */
function preserveMainOwnedWorktreeMetadata(
  workspaceId: string,
  incomingWorktrees: WorktreeData[],
  currentWorktrees: WorktreeData[],
): WorktreeData[] {
  const currentById = new Map(
    currentWorktrees.map((worktree) => [worktree.uuid, worktree]),
  );
  const currentByIncarnation = new Map(
    currentWorktrees.map((worktree) => [
      worktreeRemovalKey(workspaceId, worktree.uuid, worktree.createdAt),
      worktree,
    ]),
  );
  return incomingWorktrees.map((incomingWorktree) => {
    const current = currentById.get(incomingWorktree.uuid);
    const currentIncarnation = currentByIncarnation.get(
      worktreeRemovalKey(
        workspaceId,
        incomingWorktree.uuid,
        incomingWorktree.createdAt,
      ),
    );
    const incomingRecord: Record<string, unknown> = Object.fromEntries(
      Object.entries(incomingWorktree),
    );
    if (currentIncarnation?.storageKey !== undefined)
      incomingRecord.storageKey = currentIncarnation.storageKey;
    const identity = readWorktreeRowIdentity(workspaceId, 2, incomingRecord);
    if (identity === null) throw new TypeError('Malformed worktree identity');
    if (!current) {
      // BOTS-21: only main's creation sets a creator, never a snapshot row.
      const { createdBy: _createdBy, ...row } = incomingWorktree;
      void _createdBy;
      return { ...row, ...identity };
    }
    return {
      ...incomingWorktree,
      ...identity,
      replica: current.replica,
      creation: current.creation,
      // BOTS-21: the creator is set once by main from the trusted caller; a
      // renderer snapshot can neither add, change nor drop it.
      createdBy: current.createdBy,
      // Only main's targeted Git setup write can promote a pending checkout.
      ...(current.setupPhase === 'git-pending'
        ? { setupPhase: current.setupPhase }
        : {}),
      // Activity is written by main-process observers. A renderer snapshot
      // loaded before the latest touch must never move the inactivity
      // watermark backward or erase it.
      lastTouchedAt: current.lastTouchedAt,
      // Pinning is a targeted main-process mutation. Preserve both the true
      // marker and its deliberate absence across stale whole-list saves.
      pinned: current.pinned,
      // Visibility, labels and grouping have targeted mutations too. Keep
      // deliberate clears authoritative, just like pinning and tracked bases.
      hidden: current.hidden,
      label: current.label,
      labelSource: current.labelSource,
      labelProvisional: current.labelProvisional,
      branchGroupingOverride: current.branchGroupingOverride,
      ...(current.chatBadges !== undefined
        ? { chatBadges: current.chatBadges }
        : {}),
      // Hook pause/resume uses targeted writes. A stale sidebar save must not
      // undo a pause or resurrect keys removed by an explicit resume.
      pausedHookKeys: current.pausedHookKeys,
      // Targeted/main-process base writes own the scalar value, including an
      // absent value for worktrees that have never selected a tracked base.
      trackedBaseBranch: current.trackedBaseBranch,
      // Unlike the scalar value (whose explicit clear is `null`), clearing the
      // final per-repo override removes this property. Keep that absence
      // authoritative too, otherwise an older renderer snapshot can resurrect
      // the map immediately after the targeted IPC cleared it.
      trackedRepoBaseBranches: current.trackedRepoBaseBranches,
      // A targeted retarget also removes grouping. Keep both the current value
      // and its absence authoritative against a stale renderer snapshot.
      branchGroupingParentWorktreeId: current.branchGroupingParentWorktreeId,
    };
  });
}

/**
 * Wholesale full-file saves (e.g. the renderer persisting the entire sidebar
 * via `writeAllSidebarItems`) trust a caller-supplied snapshot. If that snapshot
 * predates an entry that was appended directly to `worktrees.json` in the main
 * process — as the Split PR engine does when it creates child worktrees during a
 * multi-minute run — a naive full-file overwrite silently drops the newer rows.
 *
 * Snapshot order is not an order mutation: keep the current registry's entire
 * live order, merging incoming fields by UUID, then append genuinely new rows.
 * Removed rows have already been tombstone-filtered from both inputs. Explicit
 * reorder/grouping operations use `updateWorkspaceWorktrees` under this same
 * lock; archive restore uses `restoreWorkspaceWorktrees` instead.
 */
function preserveCanonicalWorktreeOrder(
  incomingWorktrees: WorktreeData[],
  currentWorktrees: WorktreeData[],
): WorktreeData[] {
  const incomingById = new Map(
    incomingWorktrees.map((worktree) => [worktree.uuid, worktree]),
  );
  const currentIds = new Set(currentWorktrees.map((worktree) => worktree.uuid));
  return [
    ...currentWorktrees.map(
      (current) => incomingById.get(current.uuid) ?? current,
    ),
    ...incomingWorktrees.filter((incoming) => !currentIds.has(incoming.uuid)),
  ];
}

export async function restoreWorkspaceWorktrees(
  workspaceId: string,
  worktrees: WorktreeData[],
): Promise<void> {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
  await withWorktreeFileLock(filePath, async () => {
    const restoredKeys = worktrees.map((worktree) =>
      worktreeRemovalKey(workspaceId, worktree.uuid, worktree.createdAt),
    );
    // Only a write the enclosing W5 decision applied may lift the tombstones;
    // a refused restore keeps the rows removed (CAN-9905).
    await writeWorkspaceWorktreesFile(workspaceId, worktrees, {
      afterApply: stageRestoredTombstoneLift(restoredKeys),
    });
  });
}

function preservePromotedWorktreePhases(
  incomingWorktrees: WorktreeData[],
  currentWorktrees: WorktreeData[],
): WorktreeData[] {
  const currentById = new Map(
    currentWorktrees.map((worktree) => [worktree.uuid, worktree]),
  );

  return incomingWorktrees.map((incomingWorktree) => {
    const currentWorktree = currentById.get(incomingWorktree.uuid);
    if (
      incomingWorktree.setupPhase !== 'git-pending' ||
      currentWorktree?.setupPhase !== 'git-ready'
    ) {
      return incomingWorktree;
    }

    const nextWorktree: WorktreeData = {
      ...incomingWorktree,
      branchName: currentWorktree.branchName,
      setupPhase: 'git-ready',
    };

    if (currentWorktree.trackedBaseBranch !== undefined) {
      nextWorktree.trackedBaseBranch = currentWorktree.trackedBaseBranch;
    }
    if (currentWorktree.trackedRepoBaseBranches !== undefined) {
      nextWorktree.trackedRepoBaseBranches =
        currentWorktree.trackedRepoBaseBranches;
    }
    if (currentWorktree.healthIssue !== undefined) {
      nextWorktree.healthIssue = currentWorktree.healthIssue;
    } else {
      delete nextWorktree.healthIssue;
    }

    return nextWorktree;
  });
}

export async function updateWorkspaceWorktrees(
  workspaceId: string,
  updater: (
    worktrees: WorktreeData[],
    read?: {
      authority: WorktreeListAuthority;
      /** The named reason an unreadable list could not be read (CAN-5531, CAN-5542). */
      unserved?: W5NamedUnreadableError;
    },
  ) => WorktreeData[] | Promise<WorktreeData[]>,
  options?: WorktreeRegistryWriteOptions,
): Promise<WorktreeData[]> {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
  const worktrees = await withWorktreeFileLock(
    filePath,
    async () => {
      const detailed = await readWorkspaceWorktreesFileDetailed(workspaceId);
      // A partial read leaves out rows, so it cannot prove what a caller that
      // needs the whole registry (such as a group mutation) would change.
      if (
        (options?.requireAuthoritativeRead &&
          (detailed.authority === 'unreadable' ||
            detailed.authority === 'partial')) ||
        ((options?.requireExistingRead || options?.requireExistingList) &&
          detailed.authority === 'absent')
      )
        throw new WorktreeRegistryUnreadableError(readError(detailed.read));
      const rawWorktrees = detailed.worktrees;
      const currentWorktrees = filterRecentlyRemovedWorktrees(
        workspaceId,
        rawWorktrees,
      );

      const unserved = w5NamedUnreadable(readError(detailed.read));
      const updatedWorktrees = await updater(currentWorktrees, {
        authority: detailed.authority,
        ...(unserved ? { unserved } : {}),
      });
      const restorable = options?.restoreWorktrees ?? [];
      const nextWorktrees = restorable.length
        ? updatedWorktrees.filter(
            (row) =>
              restorable.some(
                (identity) =>
                  identity.uuid === row.uuid &&
                  identity.createdAt === row.createdAt,
              ) ||
              !isRemovalTombstoned(
                worktreeRemovalKey(workspaceId, row.uuid, row.createdAt),
              ),
          )
        : filterRecentlyRemovedWorktrees(workspaceId, updatedWorktrees);
      if (
        (options?.shouldWrite && !options.shouldWrite()) ||
        (nextWorktrees === currentWorktrees &&
          currentWorktrees === rawWorktrees)
      ) {
        await options?.afterWrite?.();
        await afterW5Commit(() => publishSidebarItemGroupsChanged(workspaceId));
        return currentWorktrees;
      }

      const restoredKeys = nextWorktrees
        .filter((row) =>
          restorable.some(
            (identity) =>
              identity.uuid === row.uuid &&
              identity.createdAt === row.createdAt,
          ),
        )
        .map((row) => worktreeRemovalKey(workspaceId, row.uuid, row.createdAt));
      // An enclosing W5 commit can still refuse this restore; the writer lifts
      // the tombstones only once its decision applies (CAN-9905).
      const liftRestored =
        restoredKeys.length > 0
          ? stageRestoredTombstoneLift(restoredKeys)
          : undefined;
      return writeWorkspaceWorktreesFile(
        workspaceId,
        nextWorktrees,
        liftRestored
          ? {
              ...options,
              afterApply: (): void => {
                options?.afterApply?.();
                liftRestored();
              },
            }
          : options,
        detailed.read,
      );
    },
    false,
    options?.onListLockHeld,
  );
  return worktrees;
}

export async function updateWorkspaceWorktree(
  workspaceId: string,
  worktreeId: string,
  updater: (worktree: WorktreeData) => WorktreeData,
): Promise<boolean> {
  let found = false;
  let changed = false;

  await updateWorkspaceWorktrees(workspaceId, (worktrees) => {
    if (worktrees.length === 0) {
      return worktrees;
    }

    const nextWorktrees = worktrees.map((worktree) => {
      if (worktree.uuid !== worktreeId) {
        return worktree;
      }

      found = true;
      const updatedWorktree = updater(worktree);
      if (updatedWorktree !== worktree) {
        changed = true;
      }
      return updatedWorktree;
    });
    return found && changed ? nextWorktrees : worktrees;
  });

  return found || changed;
}

export function reorderWorktreesById(
  worktrees: WorktreeData[],
  worktreeOrder: readonly string[] | undefined,
): WorktreeData[] {
  if (!worktreeOrder || worktreeOrder.length === 0) {
    return worktrees;
  }

  const worktreeById = new Map(
    worktrees.map((worktree) => [worktree.uuid, worktree]),
  );
  const ordered: WorktreeData[] = [];
  const addedIds = new Set<string>();
  for (const worktreeId of worktreeOrder) {
    const worktree = worktreeById.get(worktreeId);
    if (!worktree || addedIds.has(worktreeId)) {
      continue;
    }
    ordered.push(worktree);
    addedIds.add(worktreeId);
  }
  for (const worktree of worktrees) {
    if (!addedIds.has(worktree.uuid)) {
      ordered.push(worktree);
    }
  }

  return ordered.every((worktree, index) => worktree === worktrees[index])
    ? worktrees
    : ordered;
}

export async function removeWorkspaceWorktrees(
  workspaceId: string,
  shouldRemove: (worktree: WorktreeData) => boolean,
  remainingWorktreeOrder?: readonly string[],
  expectedRemainingWorktreeOrder?: readonly string[],
  options?: Pick<
    WorktreeRegistryWriteOptions,
    'requireAuthoritativeRead' | 'requireExistingList'
  >,
): Promise<WorktreeData[]> {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
  return withWorktreeFileLock(filePath, async () => {
    const {
      worktrees: rawWorktrees,
      read,
      authority,
    } = await readWorkspaceWorktreesFileDetailed(workspaceId);
    if (
      (options?.requireAuthoritativeRead &&
        (authority === 'unreadable' || authority === 'partial')) ||
      (options?.requireExistingList && authority === 'absent')
    )
      throw new WorktreeRegistryUnreadableError(readError(read));
    const currentWorktrees = filterRecentlyRemovedWorktrees(
      workspaceId,
      rawWorktrees,
    );

    const removedWorktrees: WorktreeData[] = [];
    const currentRemainingWorktrees = currentWorktrees.filter((worktree) => {
      const remove = shouldRemove(worktree);
      if (remove) {
        removedWorktrees.push(worktree);
      }
      return !remove;
    });
    const currentRemainingOrder = currentRemainingWorktrees.map(
      (worktree) => worktree.uuid,
    );
    const canApplyRequestedOrder =
      !expectedRemainingWorktreeOrder ||
      (expectedRemainingWorktreeOrder.length === currentRemainingOrder.length &&
        expectedRemainingWorktreeOrder.every(
          (worktreeId, index) => worktreeId === currentRemainingOrder[index],
        ));
    const remainingWorktrees = canApplyRequestedOrder
      ? reorderWorktreesById(currentRemainingWorktrees, remainingWorktreeOrder)
      : currentRemainingWorktrees;

    if (removedWorktrees.length === 0) {
      if (currentWorktrees !== rawWorktrees) {
        await writeWorkspaceWorktreesFile(
          workspaceId,
          currentWorktrees,
          undefined,
          read,
        );
      }
      return [];
    }

    await writeWorkspaceWorktreesFile(
      workspaceId,
      remainingWorktrees,
      {
        afterApply: () => {
          for (const worktree of removedWorktrees)
            markWorktreeRecentlyRemovedAt(
              workspaceId,
              worktree.uuid,
              worktree.createdAt,
              true,
            );
        },
      },
      read,
    );

    return removedWorktrees;
  });
}
