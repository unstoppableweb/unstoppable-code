import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import {
  CORE_WORKSPACE_ACTIVITY_SECTION_IDS,
  CoreWorktreeBranchRenameResultSchema,
  type CanopyJsonValue,
  type CoreWorktreeBranchRenameResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import { assertStorageWriteAllowed, STORAGE_OWNERSHIP } from '../../../storage';
import { IdentifierValidationError, validateId } from '../../identifiers';
import { CoreLifecycleRefusedError } from '../../workspace/source-composition-wire-errors';
import {
  createW5ExpectedRevisionCheck,
  w5ExpectedRevision,
} from '../boundary-operation';
import { setW5CommitOutcome } from '../commit-scope';
import {
  W5CommitLogError,
  W5CommitRefusedError,
  W5FileWriteRefusedError,
} from '../commit-log/errors';
import {
  createW5CommitLogFileStore,
  W5RevisionConflictError,
  type W5CommitLogFileStore,
  type W5CommitLogHostPort,
} from '../commit-log-file-store';
import type { W5CompositionPaths } from '../composition-operation';
import { readNodeW5File, type W5FileRead } from '../file-store';
import { WORKTREE_CHECKOUT_ROOT_DIRS } from '../../workspace/worktree-checkout-location';
import {
  projectW5HostPathFingerprint,
  type W5HostPathFlavor,
} from '../host-path-fingerprint';
import {
  createW5KeyedOperationRunner,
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
import type { W5WorkspaceCommandHost, W5WorkspaceManifestView } from './ports';
import { createWorkspacePrivateMemoryCommand } from './private-memory';
import {
  createW5PluginDefaultsCommand,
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

/*
 * The daemon binding of the W5 metadata command cores (W5d1, CAN-5522): the
 * same cores Electron main runs, over the daemon's own W5 host with the
 * `daemon` writer principal. Storage admission asserts ownership for every
 * target, so while the W5 rows are legacy nothing is reserved or written.
 * Hosted commits go through W5e's plain view, which shares the host's
 * final-decision queue with W6g's record authority, so an authority-routed
 * Electron write racing a hosted command is a pre-decision conflict. No
 * index or manifest commit hook is bound: publication is W5e's, once per
 * applied decision. Receipts name the authenticated principal
 * (`daemon:<principalId>:<source>`), never a lease or client instance, so a
 * retry after a lease fence or a restart replays. Each wire call of the
 * registered `core.workspace.*` commands (W7a) gets its own commands, which
 * address the call before any key is reserved (RR5).
 */

/** Matches desktop-shared's `SHARED_CONTAINER_VIEWER_PROJECT_ID`. */
export const W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID =
  'shared-container-viewer';
/** Matches desktop main's `READ_ONLY_SCOPE_ERROR`. */
export const W5_READ_ONLY_SCOPE_MESSAGE =
  'Shared-container recipient workspaces are read-only';
/** Matches desktop main's DP-1 refusal (`workspace-guarded-host.ts`). */
const REVISION_UNVERIFIED_MESSAGE =
  "This worktree's revision can't be verified, so nothing was changed.";
const HOOKS_UNSERVED_MESSAGE = "Couldn't save these hooks here. Try again.";
const COWORK_DEFAULTS_UNSERVED_MESSAGE =
  "Couldn't update these project settings here. Try again.";
const HOOK_CONTEXT_MISSING_MESSAGE =
  "Couldn't save these hooks because the change didn't say which account they run as. Try again.";

/** The desktop peer captured it before the send (CAN-4413). */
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

/**
 * Refuses unless storage ownership admits the daemon for every W5 namespace,
 * before any receipt lookup, reservation or read: a keyed request's receipt
 * belongs to a W5 decision, as the record authority's do.
 */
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

/** The desktop index repository's activity-section read rule. */
function normalizeActivitySectionOrder(value: unknown): string[] | undefined {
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
  /**
   * The view hosted commits go through: W5e's plain `events.port()`, with no
   * `publishedBy`, since no process ran post-commit work for them.
   */
  readonly host: W5CommitLogHostPort;
  /** Direct reads outside the commit log; defaults to Node reads. */
  readonly readFile?: (filePath: string) => Promise<W5FileRead>;
  readonly warn?: (message: string, context: Record<string, unknown>) => void;
  /** The worker-plane Git probe (`git-dir`); absent, no folder is a repository. */
  readonly isRepository?: (repoPath: string) => Promise<boolean>;
  /**
   * How the host spells paths, for the keyed path fingerprint. The host names
   * it; this module reads no platform.
   */
  readonly pathFlavor: W5HostPathFlavor;
  /** Trusted owner-qualified lookup adapter; reservations retain the actual request. */
  readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
  /**
   * The desktop read's hook normalizer and its stored hook reader (CAN-4413).
   * Without both the hooks update is refused, since its read and write would
   * not match Electron's.
   */
  readonly normalizeHookInputMap?: (
    hooks: HookInputMap | HookOverrides | undefined,
  ) => HookOverrides | undefined;
  readonly readStoredHooks?: W5ManifestHookReader;
  /**
   * The desktop read's plugin-selections normalizer (CAN-9912): normalizes
   * persisted default plugin selections and the preset-derived
   * `defaultPluginSelections` written by `core.workspace.cowork.update`.
   */
  readonly normalizePluginSelections?: (
    value: unknown,
  ) => ChatTabPluginSelections;
  /**
   * The desktop's manifest read (CAN-9911): a recommended connector's add
   * decides on the canonical owner and normalized defaults main's read sees.
   * Without it the add is refused.
   */
  readonly normalizeWorkspaceConfig?: W5PluginMcpAccountHost['normalizeConfig'];
  /**
   * The conversion to single-repo's host reach (CAN-9912): the source
   * repository's root through the daemon's Git reader, and its
   * `canopy.json`. Without both the conversion is refused.
   */
  /** The sidebar group reconcile of `core.worktree.update` (CAN-9912). */
  readonly sidebarGroups?: W5WorktreeSidebarGroups;
  readonly typeConversion?: {
    readonly resolveReferenceRepoPath: (
      sourceRepoPath: string,
    ) => Promise<string>;
    readonly canopyJson: W5CanopyJsonWritePort;
  };
}

/** The seven commands, bound to one authenticated principal's receipts. */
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
  /** `core.workspace.type.convert` to single-repo (CAN-9912). */
  readonly convertToSingleRepo: (
    request: WorkspaceSingleRepoConversionRequest,
  ) => Promise<WorkspaceSingleRepoConversionResult>;
  /** Worktree update and move, and retention (CAN-9912). */
  readonly worktreeSettings: W5WorktreeSettingsCommands;
  /** Cowork settings and preset-derived plugin defaults (CAN-9912). */
  readonly coworkSettings: W5CoworkSettingsCommands;
  readonly updatePluginDefaults: ReturnType<
    typeof createW5PluginDefaultsCommand
  >;
  /** A recommended connector's guarded account add (CAN-9911). */
  readonly addPluginMcpAccount: ReturnType<
    typeof createW5PluginMcpAccountCommand
  >;
}

export interface W5DaemonMetadataBranchRenameHost {
  /** Reads the workspace's worktree list for pre-reservation admission (RR5). */
  readWorktrees(
    workspaceId: string,
  ): Promise<WorktreeListRead<W5BranchRenameRow>>;
  /**
   * Runs a branch rename through the keyed single-decision runner with a
   * list lock. Provides receipt replay (I1), expected-revision check (I2),
   * and commit-locked list write (I3). Throws `recovery-required` when the
   * worktree row is absent after the git rename (I4).
   */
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

/** A worktree list row as the hook pause command reads and writes it. */
export type W5HookPauseRow = W5WorktreeListReadRow & {
  pausedHookKeys?: string[];
};

/*
 * `pausedHookKeys` is known so a cleared set stays cleared: a list write
 * merges back every field of the old row that is not known.
 */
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
  // Note: W5RevisionConflictError can also be thrown inside withCommit after
  // gitRename(), at which point attempt.beforeEffects() has already flipped
  // effectsStarted to true so runKeyed marks the reservation recovery-required.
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
    // Worker Git write interruption before mutation (refreshed retry only;
    // `cancelled` may race an already-started `git branch -m`, so keep the
    // reservation recovery-required rather than releasing it).
    if (kind === 'unavailable' && retry.kind === 'after_refresh') return true;
  }
  return false;
}

/**
 * A worktree list row as the branch rename command reads and writes it.
 * `lastKnownPrStatus` and `status` are known so a rename clears them
 * (`lastKnownPrStatus: null`, `status` omitted — matching in-process
 * `applyWorktreeBranchChange`).
 */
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

/** One wire call's admission and result hooks (W7a). */
export interface W5DaemonMetadataCall {
  /**
   * Addressing (RR5): runs only for a new key, after the receipt lookup and
   * before the reservation, so its refusal consumes no key.
   */
  readonly admitAddress: () => Promise<void>;
  /** Checks a repository change's manifest read inside the write queue. */
  readonly admitManifestRead?: (
    workspaceId: string,
    view: W5WorkspaceManifestView,
  ) => void;
  /** The workspace as an update's decision leaves it (version 2 outcomes). */
  readonly decidedWorkspace?: (workspaceId: string) => Promise<CanopyJsonValue>;
}

export interface W5DaemonMetadataBinding {
  /** The daemon's W5 root (`<data>/workspaces`). */
  readonly root: string;
  readonly store: W5CommitLogFileStore;
  /** The commands' bounded stale-file retry (A18′), with its counts. */
  readonly retry: W5DecisionOnlyRetry;
  /** The workspace index, as the commands read it. */
  readonly index: StoredWorkspaceIndexRepository;
  /** A workspace's stored `workspace.json`. */
  readManifest(workspaceId: string): Promise<WorkspaceManifestRead>;
  /** The commands for one wire call of `principalId`. */
  forCall(
    principalId: string,
    call: W5DaemonMetadataCall,
  ): W5DaemonMetadataCommands;
  /** Updates the worktree list after a git branch rename (CAN-3820). */
  readonly branchRename: W5DaemonMetadataBranchRenameHost;
  /** The settings commands' list, for the sidebar group writes (CAN-9912). */
  readonly worktreeList: Pick<
    WorktreeListRepository<W5WorktreeSettingsRow>,
    'read' | 'replace'
  >;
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
    // No hooks: W5e publishes each applied decision once.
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
  // Only the settings commands read hooks; every other command keeps them as stored.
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
  // Labelled by operation, which each command names as its wire operation.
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
      // A typed wire refusal the call's hooks throw comes before the decision.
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

  /**
   * Repository folders of the workspace's worktree checkouts, under either
   * checkout root, so an allocated id never collides with a leftover folder.
   */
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
      } catch {
        // The checkout root may not exist yet.
      }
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
            // Git has renamed the branch; any failure after this point must
            // leave the reservation recovery-required, never release it.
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
                    // Clear stale PR status to null and drop transient status
                    // (status is in knownRowFields so undefined omits it on disk),
                    // matching in-process applyWorktreeBranchChange.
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
              // Git already renamed the branch: any commit conflict, unreadable
              // file, or non-recovery refusal inside withCommit is
              // recovery-required, distinct from a clean preflight refusal
              // before Git.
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
        // Nothing to write: a refusal or an empty list decides from here.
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
      // (`raw` stays absent above: an absent list fingerprints as null.)
      const rows = previous.worktrees;
      const next = await update(rows, {
        authority: previous.complete ? 'ok' : 'partial',
        raw: previous.raw,
      });
      if (next === rows) return;
      await settingsList.replace(workspaceId, next, previous);
    },
  };

  /**
   * DP-1 for a worktree update (CAN-9912), as the desktop's wire host admits
   * it: the row's revision eligibility from one capture of its list. A
   * revision the read would withhold is refused; `no-revision` (a verified
   * list whose row has none committed) proceeds, and the counter check then
   * takes only 0. Returns the captured list's fingerprint.
   */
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

  return {
    root,
    store,
    retry,
    index,
    readManifest: (workspaceId) => manifestRepository.read(workspaceId),
    branchRename,
    worktreeList: settingsList,
    forCall(principalId, call) {
      return {
        updatePluginDefaults: createW5PluginDefaultsCommand({
          ...commandHost(principalId, call),
          manifest: manifestRepository,
          storage: commandStorage,
          normalizeSelections: (value) => {
            if (!options.normalizePluginSelections)
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message: 'Default plugin saves are unavailable on this host.',
                retry: { kind: 'never' },
              });
            return options.normalizePluginSelections(value);
          },
        }),
        addPluginMcpAccount: createW5PluginMcpAccountCommand({
          ...commandHost(principalId, call),
          manifest: manifestRepository,
          storage: commandStorage,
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
          // No script-actions notify (W7a adapter debt), so no operation id.
          afterAdd: (_workspaceId, repository) => Promise.resolve(repository),
          addOutcome: w5RepositoryAddOutcome,
          removeOutcome: w5RepositoryRemoveOutcome,
          // A path add hashes the path's fingerprint, never the path, as D8
          // asks of hosts. The hosted wire add is `addReferenced`, path-free.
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
