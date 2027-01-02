import {
  createTemporaryProjectCommand,
  type TemporaryCreate,
  type TemporaryProjectReads,
} from './temporary-create';
import { lstat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import {
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS,
  CoreWorktreeBranchRenameResultSchema,
  type CanopyJsonValue,
  type CoreWorktreeBranchRenameResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import { assertStorageWriteAllowed, STORAGE_OWNERSHIP } from '../../../storage';
import {
  allocateSafeWorkspaceId,
  IdentifierValidationError,
  validateId,
} from '../../identifiers';
import { PULL_REQUEST_ROW_FIELDS } from '../../github/pr-poller-records';
import { isErrnoException } from '../../type-guards';
import {
  CoreLifecycleRefusedError as LifecycleRefusedError,
  type CoreLifecycleRefusalShape,
} from '../../workspace/lifecycle-wire-errors';
import { readCoworkMigrationWorkspaceId } from '../../workspace/cowork-migration-lookup';
import { workspaceCreationDiagnosticsSchema } from '../commit-log/reservation-diagnostics';
import { CoreLifecycleRefusedError } from '../../workspace/source-composition-wire-errors';
import {
  createW5ExpectedRevisionCheck,
  w5ExpectedRevision,
} from '../boundary-operation';
import { setW5CommitOutcome, type W5CommitOptions } from '../commit-scope';
import {
  createW5WorktreeRowUpdate,
  W5_WORKTREE_LIFECYCLE_ROW_FIELDS,
  type W5WorktreeLifecycleRow,
  type W5WorktreeRowUpdate,
} from './worktree-row-update';
import {
  W5CommitLogError,
  W5CommitRefusedError,
  W5FileWriteRefusedError,
} from '../commit-log/errors';
import { W5CommitLogHostError } from '../commit-log-host';
import {
  createW5CommitLogFileStore,
  W5RevisionConflictError,
  type W5CommitLogFileStore,
  type W5CommitLogHostPort,
} from '../commit-log-file-store';
import {
  createW5CompositionLocks,
  type W5CompositionPaths,
} from '../composition-operation';
import { readNodeW5File, type W5FileRead } from '../file-store';
import { addOrganizationSourceHookBindings } from '../../workspace/source-hook-context-bindings';
import { WORKTREE_CHECKOUT_ROOT_DIRS } from '../../workspace/worktree-checkout-location';
import {
  projectW5HostPathFingerprint,
  type W5HostPathFlavor,
} from '../host-path-fingerprint';
import {
  createW5KeyedOperationRunner,
  type W5KeyedAttempt,
  type W5ReceiptStore,
} from '../keyed-operation';
import { w5RecordPathFor } from '../record-port/contract';
import type { W5SingleDecisionBindings } from '../single-decision-operation';
import { bindW5Storage, type W5StorageAdmission } from '../storage-binding';
import type { W5StorageTarget } from '../storage-target';
import {
  createWorkspaceIndexRepository,
  type StoredWorkspaceIndexRepository,
} from '../workspace-index-repository';
import {
  createWorkspaceManifestRepository,
  WorkspaceConfigUnreadableError,
  type W5WorkspaceManifestConfig,
  type WorkspaceManifestRead,
} from '../workspace-manifest-repository';
import {
  createWorktreeListRepository,
  type W5WorktreeListReadRow,
  type WorktreeListRead,
  type WorktreeListRepository,
} from '../worktree-list-repository';
import { decodeW5WorktreeHooksPausedOutcome } from '../worktree-outcome';
import type {
  HookInputMap,
  HookOverrides,
} from '../../workspace/workspace-config-types';
import {
  createWorktreeHookPauseCommand,
  type WorktreeHookPauseListEditor,
  type WorktreeHookPauseResult,
  type WorktreeHooksSetPausedRequest,
} from './hook-pause';
import {
  createW5DaemonManifestEditor,
  type W5ManifestHookReader,
} from './manifest-edit';
import {
  WORKSPACE_MANIFEST_KEYS,
  WORKSPACE_MANIFEST_REPOSITORY_KEYS,
} from './manifest-keys';
import {
  createWorkspaceMetadataCommands,
  type WorkspaceMetadataCommands,
} from './metadata';
import type {
  W5AccountMcpRefs,
  W5WorkspaceCommandHost,
  W5WorkspaceManifestView,
} from './ports';
import { createWorkspacePrivateMemoryCommand } from './private-memory';
import {
  createW5PluginDefaultsCommand,
  createW5RecommendedPluginsCommand,
  createW5PluginMcpAccountCommand,
  type W5PluginMcpAccountHost,
} from './plugins';
import {
  w5MetadataUpdateOutcome,
  w5PrivateMemoryOutcome,
  w5ReorderOutcome,
  w5RepositoryAddOutcome,
  w5RepositoryRemoveOutcome,
} from './projectors';
import {
  createWorkspaceRepositoryCommands,
  type WorkspaceRepositoryCommands,
} from './repositories';
import { w5DaemonReceiptCaller } from './receipt-caller';
import {
  createWorkspaceSingleRepoConversionCommand,
  type W5CanopyJsonWritePort,
  type WorkspaceSingleRepoConversionRequest,
  type WorkspaceSingleRepoConversionResult,
} from './type-convert';
import { createW5DecisionOnlyRetry, type W5DecisionOnlyRetry } from './retry';
import { classifyW5RevisionEligibility } from '../commit-log/eligibility';
import { fingerprintW5File } from '../commit-log/fingerprint';
import {
  createW5CoworkSettingsCommands,
  W5CoworkSettingsRefusedError,
  type W5CoworkSettingsCommands,
  type W5CoworkWorkEntryBaseline,
} from './cowork-settings';
import {
  createW5WorktreeSettingsCommands,
  W5WorktreeSettingsRefusedError,
  W5_WORKTREE_SETTINGS_ROW_FIELDS,
  type W5WorktreeSettingsCommands,
  type W5WorktreeSettingsListEditor,
  type W5WorktreeSettingsRow,
} from './worktree-settings';
import type { W5WorktreeSidebarGroups } from '../../sidebar-groups/w5-worktree-reconcile';
import {
  createWorkspaceSettingsCommands,
  ScriptHookSettingsRefusedError,
  type WorkspaceHooksUpdateRequest,
  type WorkspaceSettingsCommands,
} from './settings';

export const W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID =
  'shared-container-viewer';
export const W5_READ_ONLY_SCOPE_MESSAGE =
  'Shared-container recipient workspaces are read-only';
const REVISION_UNVERIFIED_MESSAGE =
  "This worktree's revision can't be verified, so nothing was changed.";
const HOOKS_UNSERVED_MESSAGE = "Couldn't save these hooks here. Try again.";
const COWORK_DEFAULTS_UNSERVED_MESSAGE =
  "Couldn't update these project settings here. Try again.";
const HOOK_CONTEXT_MISSING_MESSAGE =
  "Couldn't save these hooks because the change didn't say which account they run as. Try again.";

export function captureDaemonHookExecutionContext(
  request: WorkspaceHooksUpdateRequest,
): Promise<string | undefined> {
  const context = request.hostExecutionContext;
  if (context === undefined)
    throw new ScriptHookSettingsRefusedError(
      'invalid-request',
      HOOK_CONTEXT_MISSING_MESSAGE,
    );
  return Promise.resolve(context ?? undefined);
}

const ACTIVITY_SECTION_IDS: readonly string[] =
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS;
const W5_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
] as const;

export function assertW5DaemonHostingAdmitted(): void {
  for (const namespace of W5_NAMESPACES)
    assertStorageWriteAllowed(namespace, 'daemon', STORAGE_OWNERSHIP);
}

const admitDaemonStorage: W5StorageAdmission = (targets, operation) => {
  for (const target of targets)
    assertStorageWriteAllowed(
      target.namespace,
      target.writer,
      STORAGE_OWNERSHIP,
    );
  return operation();
};

function admitDaemonWrite<T>(
  target: W5StorageTarget,
  write: () => Promise<T>,
): Promise<T> {
  assertStorageWriteAllowed(target.namespace, target.writer, STORAGE_OWNERSHIP);
  return write();
}

function isActivitySectionId(value: string): value is string {
  return ACTIVITY_SECTION_IDS.includes(value);
}

export function normalizeActivitySectionOrder(
  value: unknown,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const normalized = entries.filter(
    (entry): entry is string =>
      typeof entry === 'string' && isActivitySectionId(entry),
  );
  return normalized.length > 0 ? normalized : undefined;
}

function assertValidId(value: unknown, label: string): asserts value is string {
  validateId(value, label);
}

export interface W5DaemonMetadataBindingOptions {
  readonly temporaryProjects?: TemporaryProjectReads;
  readonly host: W5CommitLogHostPort;
  readonly readFile?: (
    filePath: string,
    signal?: AbortSignal,
  ) => Promise<W5FileRead>;
  readonly warn?: (message: string, context: Record<string, unknown>) => void;
  readonly isRepository?: (repoPath: string) => Promise<boolean>;
  readonly pathFlavor: W5HostPathFlavor;
  readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
  readonly normalizeHookInputMap?: (
    hooks: HookInputMap | HookOverrides | undefined,
  ) => HookOverrides | undefined;
  readonly readStoredHooks?: W5ManifestHookReader;
  readonly normalizePluginSelections?: (
    value: unknown,
  ) => ChatTabPluginSelections;
  readonly normalizeWorkspaceConfig?: W5PluginMcpAccountHost['normalizeConfig'];
  readonly accountMcpRefs?: W5AccountMcpRefs;
  readonly sidebarGroups?: W5WorktreeSidebarGroups;
  readonly coworkWorkEntryBaseline?: W5CoworkWorkEntryBaseline;
  readonly typeConversion?: {
    readonly resolveReferenceRepoPath: (
      sourceRepoPath: string,
    ) => Promise<string>;
    readonly canopyJson: W5CanopyJsonWritePort;
  };
}

export interface W5DaemonMetadataCommands {
  readonly metadata: WorkspaceMetadataCommands<string>;
  readonly settings: WorkspaceSettingsCommands;
  readonly updatePrivateMemory: ReturnType<
    typeof createWorkspacePrivateMemoryCommand
  >;
  readonly repositories: WorkspaceRepositoryCommands;
  readonly setWorktreeHooksPaused: (
    request: WorktreeHooksSetPausedRequest,
  ) => Promise<WorktreeHookPauseResult<W5HookPauseRow>>;
  readonly convertToSingleRepo: (
    request: WorkspaceSingleRepoConversionRequest,
  ) => Promise<WorkspaceSingleRepoConversionResult>;
  readonly worktreeSettings: W5WorktreeSettingsCommands;
  readonly coworkSettings: W5CoworkSettingsCommands;
  readonly selectRecommendedPlugins: ReturnType<
    typeof createW5RecommendedPluginsCommand
  >;
  readonly updatePluginDefaults: ReturnType<
    typeof createW5PluginDefaultsCommand
  >;
  readonly addPluginMcpAccount: ReturnType<
    typeof createW5PluginMcpAccountCommand
  >;
}

export interface W5DaemonMetadataBranchRenameHost {
  readWorktrees(
    workspaceId: string,
  ): Promise<WorktreeListRead<W5BranchRenameRow>>;
  runKeyedRename(
    operation: string,
    caller: string,
    params: {
      workspaceId: string;
      worktreeId: string;
      branchName: string;
      repoId?: string;
      expectedRevision?: number;
      _meta: { idempotencyKey: string };
    },
    admit: () => Promise<void>,
    gitRename: () => Promise<void>,
    updatesSidebarBranch: boolean,
  ): Promise<CoreWorktreeBranchRenameResult>;
}

export type W5HookPauseRow = W5WorktreeListReadRow & {
  pausedHookKeys?: string[];
};

const HOOK_PAUSE_ROW_FIELDS: ReadonlySet<string> = new Set(['pausedHookKeys']);

function hasFenceDetails(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    typeof Reflect.get(details, 'fence') === 'string'
  );
}

function isPreEffectBranchRenameError(error: unknown): boolean {
  if (error instanceof W5RevisionConflictError) return true;
  if (error instanceof CoreLifecycleRefusedError) {
    return (
      error.reason === 'invalid-branch-name' ||
      error.reason === 'branch-unavailable' ||
      error.reason === 'checkout-unavailable' ||
      error.reason === 'invalid-request'
    );
  }
  if (error instanceof CanopyOperationError) {
    const { kind, code, details, retry } = error.payload;
    if (hasFenceDetails(details)) return true;
    if (
      code === 'worker.git.branch.callerRefused' ||
      code === 'worker.git.branch.headChanged'
    )
      return true;
    if (kind === 'unavailable' && retry.kind === 'after_refresh') return true;
  }
  return false;
}

export type W5BranchRenameRow = W5WorktreeListReadRow & {
  lastKnownPrStatus?: unknown;
  status?: unknown;
};

const BRANCH_RENAME_ROW_FIELDS: ReadonlySet<string> = new Set([
  'lastKnownPrStatus',
  'status',
]);

function hookPauseListRead(read: WorktreeListRead<W5HookPauseRow>): {
  authority: string;
  unserved?: { message: string };
} {
  if (read.authority === 'ok')
    return { authority: read.complete ? 'ok' : 'partial' };
  if (read.authority === 'unreadable' && read.error)
    return {
      authority: 'unreadable',
      unserved: { message: read.error.message },
    };
  return { authority: read.authority };
}

export interface W5DaemonMetadataCall {
  readonly admitAddress: () => Promise<void>;
  readonly admitManifestRead?: (
    workspaceId: string,
    view: W5WorkspaceManifestView,
  ) => void;
  readonly decidedWorkspace?: (workspaceId: string) => Promise<CanopyJsonValue>;
}

export interface W5DaemonMetadataBinding {
  readonly root: string;
  readonly store: W5CommitLogFileStore;
  readonly retry: W5DecisionOnlyRetry;
  readonly index: StoredWorkspaceIndexRepository;
  readManifest(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceManifestRead>;
  forCall(
    principalId: string,
    call: W5DaemonMetadataCall,
  ): W5DaemonMetadataCommands;
  readonly branchRename: W5DaemonMetadataBranchRenameHost;
  readonly worktreeList: Pick<
    WorktreeListRepository<W5WorktreeSettingsRow>,
    'read' | 'replace'
  >;
  readonly temporaryCreate?: TemporaryCreate;
  coworkCreate(request: W5CoworkCreateRequest): Promise<W5CoworkCreated>;
  readonly worktreeRows: W5WorktreeRowUpdate;
  readonly pullRequestRows: W5WorktreeRowUpdate;
  bindOrganizationSourceHooks(
    request: W5OrganizationSourceHooksRequest,
  ): Promise<W5BoundSourceHooks>;
}

export interface W5OrganizationSourceHooksRequest {
  readonly workspaceId: string;
  readonly repoId?: string;
  readonly sourceHooks: HookOverrides | undefined;
}

export interface W5BoundSourceHooks {
  readonly hooks: HookOverrides | undefined;
  readonly owner: { readonly organizationId: string } | undefined;
}

export function createW5DaemonMetadataBinding(
  options: W5DaemonMetadataBindingOptions,
): W5DaemonMetadataBinding {
  const { host, pathFlavor: flavor } = options;
  const { root } = host;
  const storage = bindW5Storage('daemon', admitDaemonStorage);
  const store = createW5CommitLogFileStore({
    getHost: () => host,
    warn: options.warn ?? ((): void => undefined),
    readFile: options.readFile ?? readNodeW5File,
    admit: storage.admit,
    admitWrite: admitDaemonWrite,
  });
  const paths: W5CompositionPaths = {
    workspaceIndex: () => w5RecordPathFor(root, { kind: 'index' }),
    workspaceManifest: (workspaceId) =>
      w5RecordPathFor(root, { kind: 'manifest', workspaceId }),
    worktreeList: (workspaceId) =>
      w5RecordPathFor(root, { kind: 'worktrees', workspaceId }),
  };
  const index = createWorkspaceIndexRepository<string>({
    store,
    filePath: paths.workspaceIndex,
    storage: storage.workspaceIndex,
    normalizeActivitySectionOrder,
    onCommitted: (): void => undefined,
    onRefused: (): void => undefined,
  });
  const manifestRepository = createWorkspaceManifestRepository({
    store,
    filePath: paths.workspaceManifest,
    storage: storage.workspaceManifest,
    knownFields: new Set(WORKSPACE_MANIFEST_KEYS),
    knownRepoFields: new Set(WORKSPACE_MANIFEST_REPOSITORY_KEYS),
  });
  const manifest = createW5DaemonManifestEditor(manifestRepository);
  const settingsManifest = createW5DaemonManifestEditor(
    manifestRepository,
    options.readStoredHooks,
  );
  const runKeyed = createW5KeyedOperationRunner({
    getReceiptStore: () => options.getReceiptStore?.(store) ?? store,
  });
  const checkExpectedRevision = createW5ExpectedRevisionCheck((...args) =>
    store.readRevisions(...args),
  );
  const commandStorage = {
    index: storage.workspaceIndex,
    manifest: storage.workspaceManifest,
  };
  const retry = createW5DecisionOnlyRetry();

  function commandHost<Source extends string>(
    principalId: string,
    call: W5DaemonMetadataCall,
  ): W5WorkspaceCommandHost<Source> {
    const decision: W5SingleDecisionBindings<Source> = {
      runKeyed: (input, decode, work) =>
        runKeyed(
          {
            ...input,
            admit: async () => {
              await call.admitAddress();
              await input.admit?.();
            },
          },
          decode,
          work,
        ),
      admitStorage: storage.admit,
      caller: (source) => w5DaemonReceiptCaller(principalId, source),
      isHostRefusal: (error) =>
        error instanceof IdentifierValidationError ||
        error instanceof CanopyOperationError,
      retryStaleDecision: (operation, attempt) => retry.run(operation, attempt),
    };
    return {
      decision,
      checkExpectedRevision,
      withCommit: (commitOptions, work) =>
        store.withCommit(commitOptions, work),
      paths,
      validateId: assertValidId,
    };
  }

  async function checkoutRepoIds(workspaceId: string): Promise<string[]> {
    const taken: string[] = [];
    for (const rootName of WORKTREE_CHECKOUT_ROOT_DIRS) {
      const worktreesRoot = join(root, workspaceId, rootName);
      try {
        for (const worktree of await readdir(worktreesRoot, {
          withFileTypes: true,
        })) {
          if (!worktree.isDirectory()) continue;
          const repos = await readdir(
            join(worktreesRoot, worktree.name, 'repos'),
            {
              withFileTypes: true,
            },
          ).catch(() => []);
          for (const entry of repos)
            if (entry.isDirectory() || entry.isSymbolicLink())
              taken.push(entry.name);
        }
      } catch {}
    }
    return taken;
  }

  const hookPauseList = createWorktreeListRepository<W5HookPauseRow>({
    store,
    filePath: paths.worktreeList,
    storage: storage.worktreeList,
    knownRowFields: HOOK_PAUSE_ROW_FIELDS,
    readRow: (row) => row,
  });
  const rowUpdate = (
    knownRowFields: ReadonlySet<string>,
  ): W5WorktreeRowUpdate =>
    createW5WorktreeRowUpdate({
      store,
      admit: (run) => storage.admit([storage.worktreeList], run),
      list: createWorktreeListRepository<W5WorktreeLifecycleRow>({
        store,
        filePath: paths.worktreeList,
        storage: storage.worktreeList,
        knownRowFields,
        readRow: (row) => row,
      }),
      lockPath: paths.worktreeList,
    });
  const worktreeRows = rowUpdate(W5_WORKTREE_LIFECYCLE_ROW_FIELDS);
  const pullRequestRows = rowUpdate(PULL_REQUEST_ROW_FIELDS);

  function bindOrganizationSourceHooks(
    request: W5OrganizationSourceHooksRequest,
  ): Promise<W5BoundSourceHooks> {
    const { workspaceId, repoId, sourceHooks } = request;
    if (!options.readStoredHooks)
      return Promise.reject(
        new Error('Binding project hooks needs a reader of the saved hooks.'),
      );
    return storage.admit([storage.workspaceManifest], () =>
      retry.run('w5.workspace.bindSourceHooks', () =>
        store.withCommit(
          {
            operation: 'w5.workspace.bindSourceHooks',
            locks: [
              { kind: 'manifest', path: paths.workspaceManifest(workspaceId) },
            ],
          },
          async () => {
            const outcome = await settingsManifest.edit<W5BoundSourceHooks>(
              workspaceId,
              (view) => {
                const at = view.repos.findIndex(({ id }) => id === repoId);
                const hooks =
                  repoId === undefined ? view.hooks : view.repos[at]?.hooks;
                const organizationId = view.owner?.organizationId;
                if (
                  organizationId === undefined ||
                  (repoId !== undefined && at < 0)
                )
                  return { result: { hooks, owner: undefined } };
                const bound = addOrganizationSourceHookBindings(
                  sourceHooks,
                  hooks,
                  organizationId,
                );
                const result = { hooks: bound, owner: { organizationId } };
                if (bound === hooks) return { result };
                if (repoId === undefined)
                  return { result, change: { hooks: bound } };
                return {
                  result,
                  change: {
                    repos: view.repos.map((repo, index) =>
                      index === at ? { ...repo, hooks: bound } : repo,
                    ),
                  },
                };
              },
            );
            if (outcome.status === 'unreadable')
              throw new WorkspaceConfigUnreadableError();
            return outcome.result;
          },
        ),
      ),
    );
  }
  const branchRenameList = createWorktreeListRepository<W5BranchRenameRow>({
    store,
    filePath: paths.worktreeList,
    storage: storage.worktreeList,
    knownRowFields: BRANCH_RENAME_ROW_FIELDS,
    readRow: (row) => row,
  });
  const hookPauseEditor: WorktreeHookPauseListEditor<W5HookPauseRow> = {
    async edit(workspaceId, update): Promise<void> {
      const previous = await hookPauseList.read(workspaceId);
      const rows = previous.authority === 'ok' ? previous.worktrees : [];
      const next = update(rows, hookPauseListRead(previous));
      if (next === rows || previous.authority !== 'ok') return;
      await hookPauseList.replace(workspaceId, next, previous);
    },
  };

  const branchRename: W5DaemonMetadataBranchRenameHost = {
    readWorktrees: (workspaceId) => branchRenameList.read(workspaceId),
    async runKeyedRename(
      operation,
      caller,
      params,
      admit,
      gitRename,
      updatesSidebarBranch,
    ): Promise<CoreWorktreeBranchRenameResult> {
      const { workspaceId, worktreeId, branchName, expectedRevision } = params;
      const resource = { kind: 'worktree', workspaceId, worktreeId } as const;
      return storage.admit([storage.worktreeList], () =>
        runKeyed(
          {
            caller,
            operation,
            idempotencyKey: params._meta.idempotencyKey,
            parameters: {
              workspaceId,
              worktreeId,
              branchName,
              ...(params.repoId !== undefined && { repoId: params.repoId }),
            },
            admit,
            isPreEffectRefusal: isPreEffectBranchRenameError,
          },
          (value) => CoreWorktreeBranchRenameResultSchema.parse(value),
          async (commitOptions, attempt) => {
            await checkExpectedRevision(resource, expectedRevision);
            await gitRename();
            attempt.beforeEffects();
            try {
              return await store.withCommit(
                {
                  ...commitOptions,
                  locks: [
                    { kind: 'list', path: paths.worktreeList(workspaceId) },
                  ],
                  expectedRevisions: w5ExpectedRevision(
                    resource,
                    expectedRevision,
                  ),
                },
                async () => {
                  const previous = await branchRenameList.read(workspaceId);
                  if (previous.authority !== 'ok' || !previous.complete) {
                    throw new W5CommitRefusedError(
                      'recovery-required',
                      `Worktree list for ${workspaceId} could not be read after the git rename. Run recovery.`,
                    );
                  }
                  const target = previous.worktrees.find(
                    (row) => row.uuid === worktreeId,
                  );
                  if (target === undefined) {
                    throw new W5CommitRefusedError(
                      'recovery-required',
                      `Worktree ${worktreeId} is missing from the list after the git rename. Run recovery.`,
                    );
                  }
                  const nextBranchName = updatesSidebarBranch
                    ? branchName
                    : target.branchName;
                  const unchanged =
                    target.branchName === nextBranchName &&
                    target.lastKnownPrStatus === null &&
                    target.status === undefined;
                  if (!unchanged) {
                    const updated = previous.worktrees.map((row) =>
                      row.uuid === worktreeId
                        ? {
                            ...target,
                            branchName: nextBranchName,
                            lastKnownPrStatus: null,
                            status: undefined,
                          }
                        : row,
                    );
                    await branchRenameList.replace(
                      workspaceId,
                      updated,
                      previous,
                    );
                  }
                  const outcome = CoreWorktreeBranchRenameResultSchema.parse({
                    workspaceId,
                    worktreeId,
                    branchName,
                  });
                  setW5CommitOutcome(outcome);
                  return outcome;
                },
              );
            } catch (error) {
              if (
                error instanceof W5RevisionConflictError ||
                error instanceof W5FileWriteRefusedError ||
                error instanceof WorkspaceConfigUnreadableError ||
                (error instanceof W5CommitLogError &&
                  error.code === 'UNSUPPORTED_SCHEMA') ||
                (error instanceof W5CommitRefusedError &&
                  error.reason !== 'recovery-required')
              ) {
                throw new W5CommitRefusedError(
                  'recovery-required',
                  `Worktree ${worktreeId} metadata could not be committed after the git rename and needs recovery.`,
                );
              }
              throw error;
            }
          },
        ),
      );
    },
  };

  const settingsList = createWorktreeListRepository<W5WorktreeSettingsRow>({
    store,
    filePath: paths.worktreeList,
    storage: storage.worktreeList,
    knownRowFields: W5_WORKTREE_SETTINGS_ROW_FIELDS,
    readRow: (row) => row,
  });
  const settingsListEditor: W5WorktreeSettingsListEditor = {
    async edit(workspaceId, update): Promise<void> {
      const previous = await settingsList.read(workspaceId);
      if (previous.authority !== 'ok') {
        await update(
          [],
          previous.authority === 'unreadable'
            ? {
                authority: 'unreadable',
                ...(previous.error && { message: previous.error.message }),
              }
            : { authority: 'absent' },
        );
        return;
      }
      const rows = previous.worktrees;
      const next = await update(rows, {
        authority: previous.complete ? 'ok' : 'partial',
        raw: previous.raw,
      });
      if (next === rows) return;
      await settingsList.replace(workspaceId, next, previous);
    },
  };

  async function admitRowRevision(
    workspaceId: string,
    worktreeId: string,
  ): Promise<string | null> {
    const file = { kind: 'worktrees', workspaceId } as const;
    const capture = await host.capture({
      files: [file],
      discoverWorkspaces: false,
    });
    const eligibility = classifyW5RevisionEligibility(
      capture,
      { kind: 'worktree', workspaceId, worktreeId },
      'complete',
    );
    if (
      eligibility.status === 'unverified' &&
      eligibility.reason !== 'no-revision'
    )
      throw new W5WorktreeSettingsRefusedError(
        eligibility.reason === 'pending'
          ? 'revision-pending'
          : 'revision-unverified',
        REVISION_UNVERIFIED_MESSAGE,
      );
    const image = capture.files.find(
      (entry) =>
        entry.kind === 'worktrees' &&
        'workspaceId' in entry &&
        entry.workspaceId === workspaceId,
    );
    return image?.state === 'present'
      ? fingerprintW5File(Buffer.from(image.base64, 'base64').toString('utf8'))
      : null;
  }

  const coworkLocks = createW5CompositionLocks(paths);

  async function allocateCoworkId(name: string): Promise<string> {
    const reservations = await store.readReservations();
    const read = await index.read();
    admitIndex(read.authority);
    const taken = new Set(read.entries.map(({ id }) => id));
    for (const { diagnostics } of reservations) {
      const claimed = claimedId(diagnostics);
      if (claimed !== undefined) taken.add(claimed);
    }
    let id = allocateSafeWorkspaceId(name, taken);
    while (
      classifyChatScopeProject(id) !== 'workspace' ||
      (await readCoworkMigrationWorkspaceId(dirname(root), id)) !== id ||
      (await occupied(join(root, id)))
    ) {
      taken.add(id);
      id = allocateSafeWorkspaceId(name, taken);
    }
    return id;
  }

  async function publishCowork(
    id: string,
    request: W5CoworkCreateRequest,
    commit: W5CommitOptions,
    attempt: W5KeyedAttempt,
  ): Promise<W5CoworkCreated> {
    const name = request.name.trim();
    const token = request.creationToken;
    let decided = false;
    const beforeDecision = (): void => {
      if (request.signal.aborted)
        refuse('cancelled', 'The create was cancelled.', 'cancelled');
      request.dispatched();
      decided = true;
      commit.beforeDecision?.();
    };
    const locks = coworkLocks({ index: true, manifests: [id], lists: [id] });
    const cowork = {
      createdAt: new Date().toISOString(),
      archiveRetentionDays: 7,
    };
    try {
      return await store.withCommit(
        { ...commit, locks, beforeDecision },
        async () => {
          await index.update(({ authority, entries }) => {
            admitIndex(authority);
            if (entries.some((indexed) => indexed.id === id)) inUse();
            const order = entries.length;
            const color = PROJECT_COLORS[order % PROJECT_COLORS.length];
            const entry = {
              id,
              name,
              type: 'cowork',
              collapsed: false,
              color,
              order,
            } as const;
            return { result: undefined, entries: [...entries, entry] };
          });
          await manifestRepository.serialize(id, async () => {
            const previous = await manifestRepository.read(id);
            if (previous.authority !== 'absent') inUse();
            const config: W5WorkspaceManifestConfig & Record<string, unknown> =
              {
                ...{ version: 1, type: 'cowork', repos: [] },
                cowork,
                ...(token !== undefined && { creationToken: token }),
              };
            await manifestRepository.replace(id, config, previous);
          });
          const outcome: W5CoworkCreated = {
            workspaceId: id,
            name,
            ...(token !== undefined && { creationToken: token }),
          };
          setW5CommitOutcome(outcome);
          return outcome;
        },
      );
    } catch (error) {
      return createFailed(error, decided, attempt);
    }
  }

  async function createCowork(
    request: W5CoworkCreateRequest,
  ): Promise<W5CoworkCreated> {
    const name = request.name.trim();
    if (!name) refuse('invalid-request', 'Project name is required', 'invalid');
    let allocated: string | undefined;
    const receipts = options.getReceiptStore?.(store) ?? store;
    const run = createW5KeyedOperationRunner({
      getReceiptStore: (): W5ReceiptStore => ({
        lookupReceipt: (receipt) => receipts.lookupReceipt(receipt),
        releaseReservation: (id) => receipts.releaseReservation(id),
        markReservationRecoveryRequired: (id, failure) =>
          receipts.markReservationRecoveryRequired(id, failure),
        reserve: (input) =>
          receipts.reserve({
            ...input,
            workspaceIdentity: allocated,
            diagnostics: allocated && {
              kind: 'local-workspace-create',
              workspaceId: allocated,
              ownedPaths: [join(root, allocated)],
              phase: 'before-canonical-commit',
            },
          }),
      }),
    });
    return storage
      .admit(storage.project, () =>
        run(
          {
            caller: request.caller,
            operation: 'core.workspace.create',
            idempotencyKey: request.idempotencyKey,
            parameters: {
              name,
              workspaceKind: 'cowork',
              ...(request.creationToken !== undefined && {
                creationToken: request.creationToken,
              }),
            },
            isPreEffectRefusal: (error) =>
              error instanceof LifecycleRefusedError,
            admit: async () => {
              allocated = await allocateCoworkId(name);
            },
          },
          decodeCreated,
          async (commit, attempt) => {
            if (allocated === undefined)
              throw new Error('The Cowork create was not admitted.');
            return publishCowork(allocated, request, commit, attempt);
          },
        ),
      )
      .catch(claimLost);
  }

  const pluginDefaults = {
    manifest: manifestRepository,
    storage: commandStorage,
    ...(options.accountMcpRefs && {
      accountMcpRefs: options.accountMcpRefs,
    }),
    normalizeSelections: (value: unknown): unknown => {
      if (!options.normalizePluginSelections)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'Default plugin saves are unavailable on this host.',
          retry: { kind: 'never' },
        });
      return options.normalizePluginSelections(value);
    },
  };
  return {
    root,
    store,
    retry,
    index,
    readManifest: (workspaceId, signal) =>
      manifestRepository.read(workspaceId, signal),
    branchRename,
    worktreeList: settingsList,
    coworkCreate: createCowork,
    ...(options.temporaryProjects && {
      temporaryCreate: createTemporaryProjectCommand({
        root,
        flavor,
        paths,
        store,
        storage,
        index,
        manifest: manifestRepository,
        list: settingsList,
        reads: options.temporaryProjects,
        createFailed,
        isOccupied: occupied,
        receipts: () => options.getReceiptStore?.(store) ?? store,
      }),
    }),
    worktreeRows,
    pullRequestRows,
    bindOrganizationSourceHooks,
    forCall(principalId, call) {
      return {
        updatePluginDefaults: createW5PluginDefaultsCommand({
          ...commandHost(principalId, call),
          ...pluginDefaults,
        }),
        selectRecommendedPlugins: createW5RecommendedPluginsCommand({
          ...commandHost(principalId, call),
          ...pluginDefaults,
        }),
        addPluginMcpAccount: createW5PluginMcpAccountCommand({
          ...commandHost(principalId, call),
          manifest: manifestRepository,
          storage: commandStorage,
          ...(options.accountMcpRefs && {
            accountMcpRefs: options.accountMcpRefs,
          }),
          normalizeConfig: (manifest) => {
            if (!options.normalizeWorkspaceConfig)
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message: 'Recommended connectors are unavailable on this host.',
                retry: { kind: 'never' },
              });
            return options.normalizeWorkspaceConfig(manifest);
          },
        }),
        metadata: createWorkspaceMetadataCommands<string>({
          ...commandHost(principalId, call),
          index: () => index,
          manifest,
          storage: commandStorage,
          isActivitySectionId,
          serializeUpdate: (work) => work(),
          updateOutcome: w5MetadataUpdateOutcome,
          reorderOutcome: w5ReorderOutcome,
          afterUpdateStaged: () => Promise.resolve(),
          afterUpdate: () => Promise.resolve(),
          afterMoveStaged: () => Promise.resolve(),
          ...(call.decidedWorkspace && {
            decidedWorkspace: call.decidedWorkspace,
          }),
        }),
        settings: createWorkspaceSettingsCommands({
          ...commandHost(principalId, call),
          manifest: settingsManifest,
          isWritableScope: (workspaceId) =>
            workspaceId !== W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
          readOnlyScopeMessage: W5_READ_ONLY_SCOPE_MESSAGE,
          normalizeHookInputMap: (hooks) => {
            if (!options.normalizeHookInputMap || !options.readStoredHooks)
              throw new ScriptHookSettingsRefusedError(
                'configuration-unavailable',
                HOOKS_UNSERVED_MESSAGE,
              );
            return options.normalizeHookInputMap(hooks);
          },
          captureHookExecutionContext: captureDaemonHookExecutionContext,
        }),
        updatePrivateMemory: createWorkspacePrivateMemoryCommand({
          ...commandHost(principalId, call),
          manifest,
          storage: commandStorage,
          hasWorkspace: async (workspaceId) =>
            (await index.read()).entries.some(
              (entry) => entry.id === workspaceId,
            ),
          outcome: w5PrivateMemoryOutcome,
        }),
        repositories: createWorkspaceRepositoryCommands({
          ...commandHost(principalId, call),
          manifest,
          storage: commandStorage,
          isRepository: (repoPath) =>
            options.isRepository?.(repoPath) ?? Promise.resolve(false),
          checkoutRepoIds,
          ...(call.admitManifestRead && {
            admitManifestRead: call.admitManifestRead,
          }),
          afterAdd: (_workspaceId, repository) => Promise.resolve(repository),
          addOutcome: w5RepositoryAddOutcome,
          removeOutcome: w5RepositoryRemoveOutcome,
          keyedParameters: (parameters) =>
            'repository' in parameters
              ? {
                  ...parameters,
                  repository: {
                    ...parameters.repository,
                    repoPath: projectW5HostPathFingerprint(
                      parameters.repository.repoPath,
                      flavor,
                    ),
                  },
                }
              : parameters,
        }),
        setWorktreeHooksPaused: createWorktreeHookPauseCommand<W5HookPauseRow>({
          ...commandHost(principalId, call),
          worktrees: hookPauseEditor,
          isWritableScope: (workspaceId) =>
            workspaceId !== W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
          readOnlyScopeMessage: W5_READ_ONLY_SCOPE_MESSAGE,
          outcomeRow: (row) =>
            decodeW5WorktreeHooksPausedOutcome({
              worktree: { ...row, id: row.uuid },
              pausedHookKeys: [],
              changed: false,
            }).worktree,
          decode: decodeW5WorktreeHooksPausedOutcome,
        }),
        convertToSingleRepo: createWorkspaceSingleRepoConversionCommand({
          ...commandHost(principalId, call),
          index,
          manifest: manifestRepository,
          readWorktrees: (workspaceId) => hookPauseList.read(workspaceId),
          storage: commandStorage,
          resolveReferenceRepoPath: (sourceRepoPath) =>
            options.typeConversion
              ? options.typeConversion.resolveReferenceRepoPath(sourceRepoPath)
              : Promise.reject(conversionUnserved()),
          canopyJson: {
            read: (repoPath) =>
              options.typeConversion
                ? options.typeConversion.canopyJson.read(repoPath)
                : Promise.reject(conversionUnserved()),
            write: (repoPath, file) =>
              options.typeConversion
                ? options.typeConversion.canopyJson.write(repoPath, file)
                : Promise.reject(conversionUnserved()),
          },
        }),
        worktreeSettings: createW5WorktreeSettingsCommands({
          ...commandHost(principalId, call),
          worktrees: settingsListEditor,
          manifest,
          storage: {
            manifest: storage.workspaceManifest,
            list: storage.worktreeList,
          },
          isWritableScope: (workspaceId) =>
            workspaceId !== W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
          readOnlyScopeMessage: W5_READ_ONLY_SCOPE_MESSAGE,
          admitRowRevision,
          ...(options.sidebarGroups && {
            sidebarGroups: options.sidebarGroups,
          }),
        }),
        coworkSettings: createW5CoworkSettingsCommands({
          ...commandHost(principalId, call),
          index,
          manifest,
          storage: { manifest: storage.workspaceManifest },
          ...(options.coworkWorkEntryBaseline && {
            workEntryBaseline: options.coworkWorkEntryBaseline,
          }),
          ...(options.accountMcpRefs && {
            accountMcpRefs: options.accountMcpRefs,
          }),
          normalizePluginSelections: (selections) => {
            if (!options.normalizePluginSelections)
              throw new W5CoworkSettingsRefusedError(
                'configuration-unavailable',
                COWORK_DEFAULTS_UNSERVED_MESSAGE,
              );
            return options.normalizePluginSelections(selections);
          },
        }),
      };
    },
  };
}

function conversionUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Converting this project is unavailable on this host.',
    retry: { kind: 'never' },
  });
}

const SHAPES = {
  conflict: { kind: 'conflict', retry: 'same-key' },
  index: {
    kind: 'failed_precondition',
    retry: 'refresh',
    code: 'invalidState',
  },
  unknown: { kind: 'unavailable', retry: 'same-key' },
  invalid: { kind: 'invalid_argument', retry: 'never' },
  cancelled: { kind: 'cancelled', retry: 'same-key' },
} as const satisfies Record<string, CoreLifecycleRefusalShape>;
const refuse = (
  reason: string,
  message: string,
  shape: keyof typeof SHAPES,
  cause?: unknown,
): never => {
  throw new LifecycleRefusedError(reason, message, SHAPES[shape], cause);
};
const inUse = (): never =>
  refuse(
    'identity-changed',
    'The local workspace id is already in use',
    'conflict',
  );
const claimLost = (error: unknown): never => {
  if (
    error instanceof W5CommitRefusedError &&
    error.reason === 'identity-conflict'
  )
    inUse();
  throw error;
};
const definitelyUnsent = (error: unknown): boolean =>
  error instanceof W5CommitRefusedError ||
  error instanceof W5RevisionConflictError ||
  (error instanceof W5CommitLogHostError &&
    error.unavailableCause !== undefined);
function createFailed(
  error: unknown,
  decided: boolean,
  attempt: W5KeyedAttempt,
): never {
  if (!decided || definitelyUnsent(error))
    throw error instanceof Error ? attempt.confirmEffectsAbsent(error) : error;
  return refuse(
    'outcome-unknown',
    'The create may have finished.',
    'unknown',
    error,
  );
}

const admitIndex = (authority: string): void => {
  if (authority !== 'ok' && authority !== 'absent')
    refuse('index-unavailable', 'The workspace index is unavailable', 'index');
};
const occupied = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    (error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return false;
      throw error;
    },
  );

export type W5CoworkCreated = Readonly<{
  workspaceId: string;
  name: string;
  creationToken?: string;
}>;
export type W5CoworkCreateRequest = Readonly<
  Record<'name' | 'idempotencyKey' | 'caller', string> & {
    creationToken?: string;
    signal: AbortSignal;
    dispatched: () => void;
  }
>;

function decodeCreated(value: unknown): W5CoworkCreated {
  const { workspaceId, name, creationToken } = (value ?? {}) as Record<
    string,
    unknown
  >;
  if (
    typeof workspaceId !== 'string' ||
    typeof name !== 'string' ||
    (creationToken !== undefined && typeof creationToken !== 'string')
  )
    throw new Error('The saved Cowork create outcome is malformed.');
  return {
    workspaceId,
    name,
    ...(creationToken !== undefined && { creationToken }),
  };
}

function claimedId(diagnostics: unknown): string | undefined {
  const parsed = workspaceCreationDiagnosticsSchema.safeParse(diagnostics);
  return parsed.success ? parsed.data.workspaceId : undefined;
}
