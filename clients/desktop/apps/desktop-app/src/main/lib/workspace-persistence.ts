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
import { isQualifiedHostPath } from '@canopy/core-runtime/node/org-projects/folder-inspection-policy';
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
  SidebarItem,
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
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  isIssueTrackerConnection,
} from '@canopy/protocol/canopy-core';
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
  w5Commit?: W5CommitOptions;
  groupMutation?: boolean;
  requireAuthoritativeRead?: boolean;
  requireExistingRead?: boolean;
  requireExistingList?: boolean;
  restoreWorktrees?: readonly Pick<WorktreeData, 'uuid' | 'createdAt'>[];
  shouldWrite?: () => boolean;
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
  retainedItemIds?: readonly string[],
) => Promise<SidebarGroupRegistryReconciliation<WorktreeData>>;

let worktreeRegistryReconciler: WorktreeRegistryReconciler | undefined;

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

export function getWorkspaceManifestRepository(): WorkspaceManifestRepository {
  return workspaceManifestRepository;
}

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

const recentlyRemovedWorktrees = new Set<string>();

const uncommittedRemovedWorktrees = new Set<string>();

const stagedRestoresByScope = new WeakMap<object, Set<string>>();

function stagedRestores(): Set<string> | undefined {
  let scope: object | undefined;
  try {
    scope = currentW5CommitScope();
  } catch {
    return undefined;
  }
  return scope ? stagedRestoresByScope.get(scope) : undefined;
}

function isRemovalTombstoned(key: string): boolean {
  return recentlyRemovedWorktrees.has(key) && !stagedRestores()?.has(key);
}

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
  stagedRestores()?.delete(key);
  if (!recentlyRemovedWorktrees.has(key)) {
    recentlyRemovedWorktrees.add(key);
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

export type WorktreeListAuthority = PersistedFileAuthority | 'partial';

function readError(read: WorktreeListRead): Error | undefined {
  return read.authority === 'unreadable' ? read.error : undefined;
}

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
  previousRead?: WorktreeListRead,
): Promise<WorktreeData[]> {
  if (options?.sidebarItemGroupId && !worktreeRegistryReconciler)
    throw new Error('Sidebar item group service is not initialized');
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
  let prepared = false;
  const commit = options?.w5Commit;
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

function storedWorktreeRows(rows: readonly WorktreeData[]): WorktreeData[] {
  return rows.map(({ discovery: _discovery, ...row }) => {
    void _discovery;
    return row;
  });
}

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

export async function readWorkspaceConfigDetailed(
  workspaceId: string,
): Promise<WorkspaceConfigDetail> {
  return (await readWorkspaceConfigState(workspaceId)).detail;
}

export interface AttachedRepository {
  projectName: string;
  name: string;
  repoPath: string;
}

export async function readAttachedRepositories(
  items: ReadonlyArray<Pick<SidebarItem, 'id' | 'name' | 'type'>>,
  options?: { requireComplete?: boolean },
): Promise<AttachedRepository[]> {
  const lists = await settleAll(
    items
      .filter((item) => item.type === 'cowork')
      .map(async (item) => {
        const {
          detail: { authority, config },
          manifest,
        } = await readWorkspaceConfigState(item.id);
        if (authority === 'unreadable')
          throw new WorkspaceConfigUnreadableError();
        const attached = config.repos.flatMap(({ name, repoPath }) =>
          isQualifiedHostPath(repoPath, hostOperatingSystem() === 'win32')
            ? [{ projectName: item.name, name, repoPath }]
            : [],
        );
        if (options?.requireComplete && manifest.authority !== 'absent') {
          if (manifest.authority !== 'ok')
            throw new WorkspaceConfigUnreadableError();
          const { repos: stored = [] } = manifest.document;
          if (!Array.isArray(stored) || stored.length !== attached.length)
            throw new WorkspaceConfigUnreadableError();
        }
        return attached;
      }),
  );
  return lists.flat();
}

export async function isWorkspaceManifestAbsent(
  workspaceId: string,
): Promise<boolean> {
  return (
    (await readWorkspaceConfigDetailed(workspaceId)).authority === 'absent'
  );
}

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

const unknownCheckoutRootsLogged = new Set<string>();

export async function resolveWorkspaceWorktreeDir(
  workspaceId: string,
  worktreeId: string,
): Promise<string> {
  if (await loadWorkspaceWorktreeCheckoutRoot(workspaceId))
    return getWorkspaceWorktreeDir(workspaceId, worktreeId);
  const legacy = getWorkspaceWorktreeDir(workspaceId, worktreeId);
  const spotlightExcluded = join(
    getWorkspaceDir(workspaceId),
    SPOTLIGHT_EXCLUDED_WORKTREE_CHECKOUTS_DIR,
    worktreeCheckoutName(workspaceId, worktreeId),
  );
  return (await entryPresent(spotlightExcluded)) &&
    !(await entryPresent(legacy))
    ? spotlightExcluded
    : legacy;
}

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
  return {
    detail:
      detail.authority === 'ok'
        ? { ...detail, config: await withAccountMcpRefs(detail.config) }
        : detail,
    manifest,
  };
}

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
          ...(authority === 'unreadable' ? { unread: true as const } : {}),
        },
        cacheable: authority !== 'unreadable',
      };
    },
  );
}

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

async function refuseUnreadableWorkspaceConfig(
  manifest: WorkspaceManifestRead,
): Promise<never> {
  const cause =
    manifest.authority === 'unreadable' ? manifest.error : undefined;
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
  } catch {}
}

export interface WorkspaceConfigUpdateRead {
  authority: 'ok' | 'absent';
  ownerMalformed: boolean;
  memoryMalformed: boolean;
}

export async function updateWorkspaceConfig<T>(
  workspaceId: string,
  update: (
    config: WorkspaceConfigFile,
    read: WorkspaceConfigUpdateRead,
  ) => T | Promise<T>,
  options?: {
    ownership?: WorkspaceConfigOwnershipWrite;
    shouldWrite?: (result: T) => boolean;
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

export function setBeforeProjectPluginDefaultsChangeHandler(
  handler: ProjectPluginDefaultsChangeHandler | undefined,
): void {
  beforeProjectPluginDefaultsChange = handler;
}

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

export const NORMALIZE_PROJECT_CHATS = 'normalize-project-chats';

export async function prepareDaemonPluginDefaultsSave(
  workspaceId: string,
  change:
    | ChatTabPluginSelections
    | ((
        config: WorkspaceConfigFile,
        stored: { readonly holdsLegacyAccountMcpRefs: boolean },
      ) => ChatTabPluginSelections | typeof NORMALIZE_PROJECT_CHATS | null)
    | null,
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
  if (readFrom !== undefined && !sameManifestRead(readFrom, manifest))
    throw new W5FileWriteRefusedError(filePath);
  if (previous.authority === 'unreadable')
    return refuseUnreadableWorkspaceConfig(manifest);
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
    ...(isIssueTrackerConnection(config.issueTracker)
      ? { issueTracker: config.issueTracker }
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

export async function readWorkspaceWorktreesDetailed(
  workspaceId: string,
  options?: {
    persistRemovalCleanup?: false;
    includeRecentlyRemoved?: true;
  },
): Promise<{
  worktrees: WorktreeData[];
  authority: WorktreeListAuthority;
  recentlyRemovedWorktreeIds?: string[];
  unserved?: W5NamedUnreadableError;
}> {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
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

export async function readWorkspaceWorktreesUnlocked(
  workspaceId: string,
): Promise<{ worktrees: WorktreeData[]; authority: WorktreeListAuthority }> {
  const { worktrees, authority } =
    await readWorkspaceWorktreesFileDetailed(workspaceId);
  return { worktrees, authority };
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

export async function readWorkspaceWorktreeIdentity(
  workspaceId: string,
  worktreeId: string,
): Promise<{ authority: WorktreeListAuthority; createdAt?: string }> {
  const { authority, worktrees } = await readWorkspaceWorktreesDetailed(
    workspaceId,
    { persistRemovalCleanup: false },
  );
  return {
    authority,
    createdAt: worktrees.find((entry) => entry.uuid === worktreeId)?.createdAt,
  };
}

export async function getWorkspaceWorktreeCreatedAt(
  workspaceId: string,
  worktreeId: string,
): Promise<string | null> {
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
    await afterW5Commit(async (): Promise<void> => {
      const { markForeignPipelineResultsSeen } =
        await import('../services/foreign-activity-sources');
      for (const [worktreeId, newlySeen] of seen.newlySeen) {
        markForeignPipelineResultsSeen(workspaceId, worktreeId, newlySeen);
      }
    });
  });
}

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
      const { createdBy: _createdBy, ...row } = incomingWorktree;
      void _createdBy;
      return { ...row, ...identity };
    }
    return {
      ...incomingWorktree,
      ...identity,
      replica: current.replica,
      creation: current.creation,
      createdBy: current.createdBy,
      ...(current.setupPhase === 'git-pending'
        ? { setupPhase: current.setupPhase }
        : {}),
      lastTouchedAt: current.lastTouchedAt,
      pinned: current.pinned,
      hidden: current.hidden,
      label: current.label,
      labelSource: current.labelSource,
      labelProvisional: current.labelProvisional,
      branchGroupingOverride: current.branchGroupingOverride,
      ...(current.chatBadges !== undefined
        ? { chatBadges: current.chatBadges }
        : {}),
      pausedHookKeys: current.pausedHookKeys,
      trackedBaseBranch: current.trackedBaseBranch,
      trackedRepoBaseBranches: current.trackedRepoBaseBranches,
      branchGroupingParentWorktreeId: current.branchGroupingParentWorktreeId,
    };
  });
}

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
