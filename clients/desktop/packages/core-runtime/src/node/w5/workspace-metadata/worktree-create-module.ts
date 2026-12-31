import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path, { dirname } from 'node:path';
import {
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_CREATE_SCHEMA_REVISION,
  WORKER_GIT_GRANTS,
  type CoreWorktreeCreateParams,
  type CoreWorktreeCreateResult,
  type CoreWorktreeCreateUnservedDetails,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { makeDefaultWorktreeBranchName } from '@canopy/protocol/worktree-branch-names';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { RuntimeService } from '../../../kernel/service-container';
import { GitBranchWriteInterrupted } from '../../git/branch-writes';
import type { RecordedWorkerGitHosts } from '../../git/recorded-worker-git-hosts';
import { WorkerGitScopeError } from '../../git/worker-git-branch-list';
import { sameRepositoryPath } from '../../workspace/member-checkouts';
import { IdentifierValidationError, validateId } from '../../identifiers';
import {
  CoreWorkspaceAddressRefusedError,
  toCoreWorkspaceMetadataWireError,
} from '../../workspace/metadata-wire-errors';
import {
  CoreLifecycleRefusedError,
  toCoreLifecycleWireError,
  worktreeCreationWireRefusal,
} from '../../workspace/lifecycle-wire-errors';
import type { WorkspaceConfigNormalizer } from '../../workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '../../workspace/workspace-config-types';
import {
  isWorktreeCreationPreEffectRefusal,
  multiRepoCreateScope,
  reserveWorktreeCreation,
  runMultiRepoCreation,
  type MultiRepoCreateScopeCheck,
  runSingleRepoCreation,
  WORKTREE_CREATE_NEEDS_REPAIR,
  WorktreeCreationRefusedError,
  type WorktreeCreateBase,
  type WorktreeCreateDecisions,
  type WorktreeCreateTarget,
  type WorktreeCreateTypes,
  type WorktreeReservation,
} from '../../worktree/create-orchestration';
import {
  applyReservedWorktreeRecordTo,
  applySetupToReservedRow,
  applyWorktreeCreationReservationTo,
  removesReservedWorktree,
  type CreatedWorktreeIncarnation,
  type CreatedWorktreeRow,
} from '../../worktree/create-record-apply';
import {
  createWorktreeCreateReservationPorts,
  isW5CommitRefusal,
  type MetadataWorktreeClaim,
} from '../../worktree/create-reservation-ports';
import {
  createDaemonWorktreeLifecycleHost,
  type DaemonWorktreeLifecycleHostOptions,
  type DaemonWorktreeLifecyclePorts,
  type DaemonWorktreeRootIssue,
} from '../../worktree/daemon-lifecycle-host';
import {
  cancelledCreateBranches,
  multiRepoMemberCheckouts,
  nameFreeInEveryRepository,
  prepareMultiRepoCreate,
  reservationCheckouts,
  sharedAvailableBranchName,
  type IncludedCheckoutGroup,
  type MultiRepoMember,
  type MultiRepoPhaseAGit,
  type PreparedMultiRepoCreate,
} from '../../worktree/daemon-multi-repo-create';
import {
  claimWorktreeMetadataDirectory,
  removeEmptyWorktreeMetadataDirectory,
  type WorktreeMetadataIdentity,
} from '../../worktree/worktree-metadata-reservation';
import {
  requestedBranchNames,
  resolveWorktreeCreationSelection,
  type WorktreeSelectionFields,
} from '../../worktree/worktree-creation-selection';
import {
  W5CommitRefusedError,
  W5FileWriteRefusedError,
} from '../commit-log/errors';
import { W5RevisionConflictError } from '../commit-log-file-store';
import { setW5CommitOutcome, type W5CommitOptions } from '../commit-scope';
import {
  createW5KeyedOperationRunner,
  type W5KeyedAttempt,
} from '../keyed-operation';
import { w5RecordPathFor } from '../record-port/contract';
import { WorktreeRegistryUnreadableError } from '../worktree-list-repository';
import {
  createW5DaemonMetadataBinding,
  W5_READ_ONLY_SCOPE_MESSAGE,
  W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import { admitW5Workspace } from './branch-rename-module';
import { w5DaemonReceiptCaller } from './receipt-caller';
import {
  daemonMultiRepoPhaseAGit,
  servesEveryMemberId,
} from './worktree-create-multi-repo';
import {
  createW5WorktreeSidebarGroups,
  type W5WorktreeSidebarGroupHost,
} from '../../sidebar-groups/w5-worktree-reconcile';
import type { W5WorkEntryHostDeps } from '../../work-entries/daemon-host';
import type { W5WorktreeLifecycleRow } from './worktree-row-update';

export const W5_HOSTED_WORKTREE_CREATE_OPERATIONS: readonly string[] = [
  'core.worktree.create',
];

const CREATE = 'core.worktree.create';

export type WorktreeCreateBranchDeletePreference = 'on' | 'off' | 'unknown';

export interface WorktreeCreateAddedCheckout {
  readonly target: WorktreeCreateTarget;
  readonly repositoryPath: string;
  readonly checkoutPath: string;
  readonly commit?: string | undefined;
}

export interface WorktreeCreateListedRow {
  readonly uuid: string;
  readonly displayName: string;
  readonly branchName: string;
  readonly compatibilitySymlinks?: readonly { readonly path: string }[];
}

export type WorktreeCreateDeferredSettlement =
  | { readonly state: 'ready'; readonly branchName: string }
  | { readonly state: 'cancelled' }
  | { readonly state: 'failed' };

export interface WorktreeCreateDeferredAdmitRequest {
  readonly principalId: string;
  readonly clientInstanceId: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}

export interface WorktreeCreateDeferredAdmission {
  readonly operationId: string;
  start(run: () => Promise<WorktreeCreateDeferredSettlement>): void;
  abandon(): Promise<void>;
}

export type WorktreeCreateInterruptedRow =
  | { readonly state: 'ready'; readonly branchName: string }
  | { readonly state: 'gone' }
  | { readonly state: 'recovery-required' };

export type WorktreeCreateRecoverInterrupted = (row: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}) => Promise<WorktreeCreateInterruptedRow>;

export interface WorktreeCreateDeferredSetupPort {
  admit(
    setup: WorktreeCreateDeferredAdmitRequest,
  ): Promise<WorktreeCreateDeferredAdmission>;
  readonly service?: RuntimeService;
  attachRecovery?(recover: WorktreeCreateRecoverInterrupted): void;
}

export interface W5HostedWorktreeCreateModuleOptions extends W5DaemonMetadataBindingOptions {
  readonly deferredSetup?: WorktreeCreateDeferredSetupPort;
  readonly guard?: RuntimeInstructionGuard;
  readonly sidebarGroupHost?: W5WorktreeSidebarGroupHost;
  readonly workEntries?: W5WorkEntryHostDeps;
  readonly lifecycle: Omit<
    DaemonWorktreeLifecycleHostOptions,
    'updateRow' | 'getReceiptStore' | 'rootFiles'
  > & {
    removeAddedCheckout(
      checkout: WorktreeCreateAddedCheckout,
      context: CanopyHandlerContext,
      force?: boolean,
    ): Promise<void>;
  };
  readonly undoesFailure?: (context: CanopyHandlerContext) => boolean;
  readonly git: Pick<
    RecordedWorkerGitHosts,
    | 'isBranchNameAvailable'
    | 'isValidBranchName'
    | 'repositoryKey'
    | 'existingBranchFacts'
    | 'resolveBase'
    | 'checkoutRegistered'
  >;
  readonly normalizeWorkspaceConfig: WorkspaceConfigNormalizer['normalizeWorkspaceConfig'];
  resolveReferenceRepoPath(
    repoPath: string,
    context: CanopyHandlerContext,
  ): Promise<string>;
  readSandboxEnabled(): Promise<boolean>;
  deleteBranchOnArchive(): Promise<WorktreeCreateBranchDeletePreference>;
  readonly naming: {
    generateName(taken: Set<string>): string;
    isClaimableName(name: string): boolean;
    collectReservedNames(
      workspaceId: string,
      rows: readonly WorktreeCreateListedRow[],
      probe:
        | {
            readonly repositoryPaths: readonly string[];
            readonly reserveBranchNames: boolean;
          }
        | undefined,
      context: CanopyHandlerContext,
    ): Promise<Iterable<string>>;
    isStorageClean(workspaceId: string, worktreeId: string): Promise<boolean>;
  };
  metadataDir(
    workspaceId: string,
    worktreeId: string,
    displayName: string,
  ): string;
  checkoutPath(
    workspaceId: string,
    manifest: Record<string, unknown>,
    displayName: string,
  ): string;
}

type CreateRow = W5WorktreeLifecycleRow &
  CreatedWorktreeRow & {
    readonly creation?: {
      readonly operationId: string;
      readonly state: string;
      readonly phase: unknown;
      readonly checkouts: readonly {
        readonly repositoryPath: string;
        readonly checkoutPath: string;
      }[];
    };
    trackedBaseBranch?: string;
    includedRepoIds?: string[];
    healthIssue?: unknown;
  };

type CreateListDecision<R> = { rows: CreateRow[] | null; result: R };

interface SingleRepoAdmitted {
  readonly kind: 'single-repo';
  readonly manifest: Record<string, unknown>;
  readonly referenceRepoPath: string;
  readonly explicitBranch: string | null;
  readonly existingBranch: string | null;
  readonly base: WorktreeCreateBase | null;
}

interface MultiRepoAdmitted {
  readonly kind: 'multi-repo';
  readonly manifest: Record<string, unknown>;
  readonly projectName: string;
  readonly includedRepoIds?: readonly string[];
  readonly prepared: PreparedMultiRepoCreate<MultiRepoMember>;
  readonly scopeCheck: MultiRepoCreateScopeCheck;
}

type Admitted = SingleRepoAdmitted | MultiRepoAdmitted;

interface CreateCheckout {
  readonly repositoryPath: string;
  readonly checkoutPath: string;
}

interface CreateCall {
  readonly workspaceId: string;
  readonly operationId: string;
  readonly context: CanopyHandlerContext;
  readonly deferred: boolean;
  readonly requestedBranch: string | null;
  scope(worktreeId: string): WorktreeCreateTarget;
  defaultBranch(displayName: string): string;
}

interface CreateState {
  added: WorktreeCreateAddedCheckout[];
  addFailed?: Error;
  cancelled?: CancelKind;
  readonly undo?: {
    readonly operationId: string;
    readonly directories: {
      path: string;
      identity: WorktreeMetadataIdentity | undefined;
    }[];
  };
  recovery?: Error;
  recoveryWriteFailed?: unknown;
  scheduled?: () => Promise<
    string | null | typeof WORKTREE_CREATE_NEEDS_REPAIR
  >;
  pending?: {
    branchName: string;
    trackedBaseBranch?: string;
    trackedRepoBaseBranches?: Readonly<Record<string, string>>;
  };
}

interface SharedCreate {
  readonly call: CreateCall;
  readonly claim: MetadataWorktreeClaim;
  readonly worktree: CreateRow;
  readonly target: WorktreeCreateTarget;
  readonly checkoutPath: string;
  readonly ports: DaemonWorktreeLifecyclePorts;
  readonly state: CreateState;
  readonly shouldContinue: () => Promise<boolean>;
  readonly cancelled: (
    createdBranchName: string | null,
    createdRepoBranches?: ReadonlyMap<string, string>,
  ) => Promise<void>;
}

interface CreatedBranch {
  readonly scope: { readonly workspaceId: string; readonly repoId?: string };
  readonly branch: string;
  readonly tip: string;
  readonly target: WorktreeCreateTarget;
}

interface CreateKind {
  readonly probeRepositoryPaths: readonly string[];
  checkouts(displayName: string): CreateCheckout[];
  readonly rowFields: {
    readonly trackedBaseBranch?: string;
    readonly includedRepoIds?: string[];
    readonly trackedRepoBaseBranches?: Record<string, string>;
  };
  worktreeFolder(rootCheckoutPath: string): string | undefined;
  repositoryScope(repositoryPath: string): { readonly repoId?: string };
  readonly isCandidateUsable?: (displayName: string) => Promise<boolean>;
  readonly expectedRepository:
    | string
    | ((target: WorktreeCreateTarget) => string | undefined);
  rootCheckoutPath(worktree: CreateRow, displayName: string): string;
  reservedCheckouts(
    target: WorktreeCreateTarget,
    rootCheckoutPath: string,
  ): WorktreeCreateAddedCheckout[];
  createdBranches(
    target: WorktreeCreateTarget,
    createdBranchName: string | null,
    createdRepoBranches: ReadonlyMap<string, string> | undefined,
    createdTargets: ReadonlyMap<string, string>,
  ): CreatedBranch[];
  run(shared: SharedCreate): Promise<CreateRunResult>;
}

interface DaemonCreateTypes extends WorktreeCreateTypes {
  readonly worktree: CreateRow;
  readonly healthIssue: Record<string, unknown>;
}

type CancelKind = 'cancelled' | 'deadline_exceeded';

type CreateRunResult = { readonly created: CoreWorktreeCreateResult };

type CreateOutcome = CreateRunResult | { readonly cancelled: CancelKind };

function createFingerprintParameters(
  params: CoreWorktreeCreateParams,
): Record<string, unknown> {
  return {
    workspaceId: params.workspaceId,
    branch: params.branch,
    existingBranch: params.existingBranch,
    suggestedBranch: params.suggestedBranch,
    baseBranch: params.baseBranch,
    baseWorktreeId: params.baseWorktreeId,
    includedRepositoryIds: params.includedRepositoryIds,
    sidebarItemGroupId: params.sidebarItemGroupId,
    baseHeadSha: params.baseHeadSha,
    targetId: params.targetId,
    worktreeId: params.worktreeId,
    firstChat: params.firstChat,
    firstMessage: params.firstMessage,
    setup: params.setup,
  };
}

function createFingerprint(params: CoreWorktreeCreateParams): string {
  return createHash('sha256')
    .update(JSON.stringify(createFingerprintParameters(params)))
    .digest('hex');
}

function answerPorts(
  call: CreateCall,
  state: CreateState,
  worktreeId: string,
): {
  schedule(setup: NonNullable<CreateState['scheduled']>): void;
  respond(result: {
    branchName: string;
    setupPhase?: 'git-pending';
    trackedBaseBranch?: string;
    trackedRepoBaseBranches?: Readonly<Record<string, string>>;
  }): Promise<CreateRunResult>;
} {
  return {
    schedule: (setup) => {
      if (!call.deferred)
        throw new Error('A synchronous create runs its setup inline.');
      state.scheduled = setup;
    },
    respond: ({
      branchName,
      setupPhase,
      trackedBaseBranch,
      trackedRepoBaseBranches,
    }) => {
      if (setupPhase === 'git-pending')
        state.pending = {
          branchName,
          ...(trackedBaseBranch !== undefined && { trackedBaseBranch }),
          ...(trackedRepoBaseBranches !== undefined && {
            trackedRepoBaseBranches,
          }),
        };
      return Promise.resolve({
        created: {
          operationId: call.operationId,
          kind: CREATE,
          status: 'completed',
          workspaceId: call.workspaceId,
          worktreeId,
          branchName,
          setupPhase: setupPhase ?? 'git-ready',
        },
      });
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCreateRow(row: W5WorktreeLifecycleRow): row is CreateRow {
  if (row.creation === undefined) return true;
  const { creation } = row;
  return (
    isRecord(creation) &&
    typeof creation.operationId === 'string' &&
    typeof creation.state === 'string' &&
    Array.isArray(creation.checkouts) &&
    creation.checkouts.every(
      (checkout: unknown) =>
        isRecord(checkout) &&
        typeof checkout.repositoryPath === 'string' &&
        typeof checkout.checkoutPath === 'string',
    )
  );
}

function createRows(rows: readonly W5WorktreeLifecycleRow[]): CreateRow[] {
  const typed = rows.filter(isCreateRow);
  if (typed.length !== rows.length) throw new WorktreeRegistryUnreadableError();
  return typed;
}

function decodeOutcome(value: unknown): CreateOutcome {
  if (isRecord(value)) {
    if (
      value.cancelled === 'cancelled' ||
      value.cancelled === 'deadline_exceeded'
    )
      return { cancelled: value.cancelled };
    const created = value.created;
    if (
      isRecord(created) &&
      typeof created.operationId === 'string' &&
      typeof created.workspaceId === 'string' &&
      typeof created.worktreeId === 'string' &&
      typeof created.branchName === 'string'
    )
      return {
        created: {
          operationId: created.operationId,
          kind: CREATE,
          status: 'completed',
          workspaceId: created.workspaceId,
          worktreeId: created.worktreeId,
          branchName: created.branchName,
          setupPhase:
            created.setupPhase === 'git-pending' ? 'git-pending' : 'git-ready',
        },
      };
  }
  throw new Error('The saved worktree create outcome is unreadable.');
}

function unserved(
  details: CoreWorktreeCreateUnservedDetails,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details,
    retry: { kind: 'never' },
  });
}

const unservedErrors = new WeakSet<object>();
const isUnreadableRecord = (error: unknown): boolean =>
  error instanceof WorkerGitScopeError && error.reason === 'unsupported';
const UNREADABLE_RECORD_MESSAGE =
  "Couldn't create this worktree in the background service. It can't read this project's repositories.";
function refuseUnserved(
  details: CoreWorktreeCreateUnservedDetails,
  message: string,
): never {
  const error = unserved(details, message);
  unservedErrors.add(error);
  throw error;
}

const UNSERVED_FIELDS = [
  'suggestedBranch',
  'sidebarItemGroupId',
  'baseHeadSha',
  'targetId',
  'firstChat',
  'firstMessage',
] as const;

const MULTI_REPO_ONLY_FIELDS = ['includedRepositoryIds'] as const;

function deadlinePassed(context: CanopyHandlerContext): boolean {
  const { deadlineAt } = context.metadata;
  return deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now();
}

function stopKind(context: CanopyHandlerContext): CancelKind | undefined {
  if (context.signal.reason === 'deadline' || deadlinePassed(context))
    return 'deadline_exceeded';
  if (context.signal.aborted) return 'cancelled';
  return undefined;
}

function detached(context: CanopyHandlerContext): CanopyHandlerContext {
  return {
    ...context,
    signal: new AbortController().signal,
    metadata: { ...context.metadata, deadlineAt: undefined },
  };
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function setupFailureHealthIssue(
  worktreePath: string,
  error: Error,
): Record<string, unknown> {
  return {
    status: 'broken',
    code: 'git-error',
    message: 'Worktree setup failed.',
    checkedAt: new Date().toISOString(),
    worktreePath,
    gitError: error.message,
  };
}

function interruptedBeforeEffects(
  error: GitBranchWriteInterrupted,
  context: CanopyHandlerContext,
): CanopyOperationError {
  return error.reason === 'cancelled'
    ? new CanopyOperationError(
        {
          kind: stopKind(context) ?? 'cancelled',
          message: 'The worktree create was stopped before it began.',
          retry: { kind: 'never' },
        },
        error,
      )
    : new CanopyOperationError(
        {
          kind: 'unavailable',
          message: "Git isn't available right now. Try again.",
          retry: { kind: 'same_idempotency_key' },
        },
        error,
      );
}

function isW5Refusal(error: unknown): boolean {
  return (
    error instanceof W5CommitRefusedError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof W5RevisionConflictError ||
    error instanceof WorktreeCreationRefusedError ||
    error instanceof WorktreeRegistryUnreadableError
  );
}

function recoveryOutcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "This worktree's setup failed and couldn't be recorded. Try again with the same request.",
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

function recoveryRequired(error: unknown): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError(
    'recovery-required',
    errorMessage(error),
    { kind: 'failed_precondition', retry: 'never', code: 'recoveryRequired' },
    error,
  );
}

function completionOutcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        'The worktree may have been created. Check this project before trying again.',
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

function unlessMissing<T>(missing: T): (error: unknown) => T {
  return (error) => {
    if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
    return missing;
  };
}

async function assertHoldsOnly(
  folder: string,
  checkouts: readonly WorktreeCreateAddedCheckout[],
): Promise<void> {
  const own = new Set(
    checkouts.map(({ checkoutPath }) => path.basename(checkoutPath)),
  );
  const list = (directory: string): Promise<string[]> =>
    readdir(directory).catch(unlessMissing<string[]>([]));
  if (
    (await list(folder)).some((name) => name !== 'repos') ||
    (await list(path.join(folder, 'repos'))).some((name) => !own.has(name))
  )
    throw new Error(
      `The new worktree was kept at ${folder}, because it holds other files.`,
    );
}

async function removeEmptyFolder(folder: string): Promise<void> {
  for (const directory of [path.join(folder, 'repos'), folder])
    await rmdir(directory).catch(unlessMissing(undefined));
}

type Destination = {
  key: string;
  workspaceId: string;
  install: (id: string) => Promise<void>;
};
const destinations = new AsyncLocalStorage<Destination>();
export function withWorktreeDestination<T>(
  destination: Destination,
  create: () => Promise<T>,
): Promise<T> {
  return destinations.run(destination, create);
}

export function createW5HostedWorktreeCreateModule(
  options: W5HostedWorktreeCreateModuleOptions,
): RuntimeModule {
  const readGrouping = options.sidebarGroupHost;
  const groups =
    readGrouping &&
    createW5WorktreeSidebarGroups({
      ...readGrouping,
      root: options.host.root,
      appWorkspacesRoot: options.workEntries?.appWorkspacesRoot,
      readItemSortMode: async (workspaceId) => {
        const read = await binding.readManifest(workspaceId);
        return read.authority === 'ok' &&
          read.document.itemSortMode === 'last-updated'
          ? 'last-updated'
          : 'manual';
      },
      warn: (): void => undefined,
    });
  const binding = createW5DaemonMetadataBinding(options);
  const definition = CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[CREATE];
  const runKeyed = createW5KeyedOperationRunner({
    getReceiptStore: () =>
      options.getReceiptStore?.(binding.store) ?? binding.store,
  });
  const lifecycleHost = createDaemonWorktreeLifecycleHost({
    ...options.lifecycle,
    getReceiptStore: (store) => options.getReceiptStore?.(store) ?? store,
    updateRow: () =>
      Promise.reject(new Error('A create decides its rows itself.')),
    rootFiles: () => {
      throw new Error('A create here has no root files.');
    },
  });
  const listLockPath = (workspaceId: string): string =>
    w5RecordPathFor(binding.root, { kind: 'worktrees', workspaceId });

  const writeList = async <R>(
    workspaceId: string,
    apply: (
      rows: CreateRow[],
    ) => CreateListDecision<R> | Promise<CreateListDecision<R>>,
    hooks?: {
      markPublicationStarted?: () => void;
      beforeAttempt?: () => Promise<{ result: R } | undefined>;
    },
  ): Promise<R> => {
    let writing = false;
    const attempt = async (): Promise<{
      result: R;
      finish: () => Promise<void> | undefined;
    }> => {
      writing = false;
      if (hooks?.beforeAttempt) {
        const skipped = await hooks.beforeAttempt();
        if (skipped) return { result: skipped.result, finish: () => undefined };
      }
      let release:
        | ((persist?: () => Promise<void>) => Promise<void>)
        | undefined;
      let afterWrite: (() => Promise<void>) | undefined;
      try {
        const result = await binding.worktreeRows.updateList(
          workspaceId,
          CREATE,
          async (listed) => {
            const rows = createRows(listed);
            const decided = await apply(rows);
            let next = decided.rows;
            if (next !== null && groups && groups.affectsGroups(rows, next)) {
              release = await groups.hold(workspaceId);
              const reconciled = await groups.reconcile(
                workspaceId,
                rows,
                next,
                () => {
                  throw new WorktreeCreationRefusedError(
                    'configuration-unavailable',
                    "Couldn't read this project's sidebar groups. Try again.",
                  );
                },
              );
              afterWrite = reconciled.afterWrite;
              next = reconciled.rows;
            }
            return { rows: next, result: decided.result };
          },
          {
            beforeWrite: () => {
              writing = true;
            },
          },
        );
        return { result, finish: () => release?.(afterWrite) };
      } catch (error) {
        await release?.();
        throw error;
      }
    };
    try {
      const { result, finish } = await binding.retry.run(CREATE, attempt);
      await finish();
      return result;
    } finally {
      if (writing) hooks?.markPublicationStarted?.();
    }
  };

  const readRow = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<W5WorktreeLifecycleRow | undefined> => {
    const list = await binding.worktreeList.read(workspaceId);
    if (list.authority !== 'ok') throw new WorktreeRegistryUnreadableError();
    const row = list.worktrees.find((entry) => entry.uuid === worktreeId);
    if (row === undefined && !list.complete)
      throw new WorktreeRegistryUnreadableError();
    return row;
  };

  const recoverInterrupted: WorktreeCreateRecoverInterrupted = ({
    workspaceId,
    worktreeId,
    createdAt,
  }) =>
    writeList(
      workspaceId,
      (
        rows,
      ): { rows: CreateRow[] | null; result: WorktreeCreateInterruptedRow } => {
        const row = rows.find(
          (entry) => entry.uuid === worktreeId && entry.createdAt === createdAt,
        );
        if (row === undefined) return { rows: null, result: { state: 'gone' } };
        if (row.creation?.state !== 'pending')
          return {
            rows: null,
            result:
              row.setupPhase === 'git-ready' &&
              row.creation?.state !== 'recovery-required'
                ? { state: 'ready', branchName: row.branchName }
                : { state: 'recovery-required' },
          };
        const next = applyReservedWorktreeRecordTo(
          rows,
          { uuid: worktreeId, createdAt },
          {
            kind: 'worktree.create.phase',
            phase: undefined,
            recoveryRequired: true,
            healthIssue: setupFailureHealthIssue(
              row.creation.checkouts[0]?.checkoutPath ?? '',
              new Error('The background service stopped during setup.'),
            ),
          },
        );
        if ('refusal' in next || !next.updated)
          return { rows: null, result: { state: 'recovery-required' } };
        return {
          rows: next.worktrees,
          result: { state: 'recovery-required' },
        };
      },
    );
  options.deferredSetup?.attachRecovery?.(recoverInterrupted);

  const admit = async (
    params: CoreWorktreeCreateParams,
    context: CanopyHandlerContext,
  ): Promise<Admitted> => {
    const { workspaceId } = params;
    if (workspaceId === W5_SHARED_CONTAINER_VIEWER_WORKSPACE_ID)
      throw new WorktreeCreationRefusedError(
        'read-only-scope',
        W5_READ_ONLY_SCOPE_MESSAGE,
      );
    validateId(workspaceId, 'workspaceId');
    if (params.worktreeId !== undefined)
      validateId(params.worktreeId, 'worktreeId');
    if (params.baseWorktreeId !== undefined)
      validateId(params.baseWorktreeId, 'baseWorktreeId');
    params.includedRepositoryIds?.forEach((id, index) =>
      validateId(id, `includedRepositoryIds[${index}]`),
    );
    for (const field of UNSERVED_FIELDS)
      if (params[field] != null)
        refuseUnserved(
          { reason: 'field-unserved', field },
          'This option is unavailable for a worktree created here.',
        );
    if (
      params.setup !== undefined &&
      (options.deferredSetup === undefined ||
        options.undoesFailure?.(context) === true)
    )
      refuseUnserved(
        { reason: 'field-unserved', field: 'setup' },
        'This option is unavailable for a worktree created here.',
      );
    if (params.baseWorktreeId !== undefined)
      refuseUnserved(
        { reason: 'base-worktree-unserved' },
        'Starting a worktree from another worktree is unavailable here.',
      );
    const selectionFields = {
      ...(params.branch !== undefined && { branchName: params.branch }),
      ...(params.existingBranch !== undefined && {
        existingBranch: params.existingBranch,
      }),
      ...(params.suggestedBranch !== undefined && {
        suggestedBranch: params.suggestedBranch,
      }),
      ...(params.baseBranch !== undefined && {
        baseBranch: params.baseBranch,
      }),
    };
    const multiRepoFields = MULTI_REPO_ONLY_FIELDS.some(
      (field) => params[field] != null,
    );
    const earlySelection = multiRepoFields
      ? undefined
      : resolveWorktreeCreationSelection(selectionFields, 'single-repo');

    await admitW5Workspace(binding, workspaceId);
    const manifestRead = await binding.readManifest(workspaceId);
    const detail = options.normalizeWorkspaceConfig(manifestRead);
    if (detail.authority === 'unreadable')
      throw new WorktreeCreationRefusedError(
        'configuration-unavailable',
        "Couldn't create this worktree because this project's settings couldn't be read.",
      );
    const { config } = detail;
    if (config.type === 'multi-repo') {
      if (manifestRead.authority !== 'ok')
        throw new WorktreeCreationRefusedError(
          'configuration-unavailable',
          "Couldn't create this worktree because this project's settings couldn't be read.",
        );
      return admitMultiRepo(
        params,
        context,
        manifestRead.document,
        config,
        selectionFields,
      );
    }
    for (const field of MULTI_REPO_ONLY_FIELDS)
      if (params[field] != null)
        refuseUnserved(
          { reason: 'field-unserved', field },
          'This option is unavailable for a worktree created here.',
        );
    const selection =
      earlySelection ??
      resolveWorktreeCreationSelection(selectionFields, 'single-repo');
    if (config.type !== 'single-repo')
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree in this kind of project is unavailable here.',
      );
    if (!config.repoPath || manifestRead.authority !== 'ok')
      throw new WorktreeCreationRefusedError(
        'unsupported-workspace',
        `Project ${workspaceId} is not a single-repo project`,
      );
    if (!path[options.pathFlavor].isAbsolute(config.repoPath))
      throw new IdentifierValidationError(
        'Invalid repoPath: must be an absolute path',
      );
    await refuseSandbox();
    const referenceRepoPath = await options.resolveReferenceRepoPath(
      config.repoPath,
      context,
    );

    const scope = { workspaceId, worktreeId: randomUUID() };
    const { explicitBranch, existingBranch } = requestedBranchNames(
      selection.branch,
    );
    if (explicitBranch !== null) {
      if (
        !(await options.git.isValidBranchName(scope, explicitBranch, context))
      )
        throw new WorktreeCreationRefusedError(
          'invalid-branch-name',
          `Invalid branch name: "${explicitBranch}"`,
        );
      if (
        !(await options.git.isBranchNameAvailable(
          scope,
          explicitBranch,
          context,
        ))
      )
        throw new WorktreeCreationRefusedError(
          'branch-reserved',
          `Branch name "${explicitBranch}" is already in use`,
        );
    }
    if (existingBranch !== null) {
      const facts = await options.git.existingBranchFacts(
        scope,
        existingBranch,
        context,
      );
      if (!facts.local && !facts.remote)
        throw new WorktreeCreationRefusedError(
          'branch-not-found',
          facts.originRefreshed
            ? `Branch "${existingBranch}" was not found`
            : `Branch "${existingBranch}" was not found, and origin could not be refreshed`,
        );
      if (facts.checkedOutAt !== undefined)
        throw new WorktreeCreationRefusedError(
          'branch-checked-out',
          `Branch "${existingBranch}" is already checked out in another worktree`,
        );
    }
    let base: WorktreeCreateBase | null = null;
    if (selection.base.kind === 'branch') {
      const { baseBranch } = selection.base;
      const resolved = await options.git.resolveBase(
        scope,
        baseBranch,
        context,
      );
      if (resolved === 'origin-missing')
        throw new WorktreeCreationRefusedError(
          'base-not-found',
          `Base branch "${baseBranch}" was not found`,
        );
      if (resolved === 'unsupported')
        refuseUnserved(
          { reason: 'base-ref-unserved' },
          'Starting a worktree from this base is unavailable here.',
        );
      base = resolved;
    }
    return {
      kind: 'single-repo',
      manifest: manifestRead.document,
      referenceRepoPath,
      explicitBranch,
      existingBranch,
      base,
    };
  };

  const phaseAGit = (
    workspaceId: string,
    context: CanopyHandlerContext,
  ): MultiRepoPhaseAGit =>
    daemonMultiRepoPhaseAGit({
      workspaceId,
      context,
      git: options.git,
      refuseBaseUnserved: () =>
        refuseUnserved(
          { reason: 'base-ref-unserved' },
          'Starting a worktree from this base is unavailable here.',
        ),
    });

  const admitMultiRepo = async (
    params: CoreWorktreeCreateParams,
    context: CanopyHandlerContext,
    manifest: Record<string, unknown>,
    config: WorkspaceConfigFile,
    selectionFields: WorktreeSelectionFields,
  ): Promise<MultiRepoAdmitted> => {
    const { workspaceId } = params;
    const refuseUnreadableRecord = (error: unknown): never => {
      if (isUnreadableRecord(error))
        refuseUnserved(
          { reason: 'workspace-kind-unserved' },
          UNREADABLE_RECORD_MESSAGE,
        );
      throw error;
    };
    if (params.setup !== undefined)
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Setting up a worktree after its answer is unavailable in this kind of project.',
      );
    if (manifest.owner !== undefined)
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree in a shared project is unavailable here.',
      );
    const rawRepos = manifest.repos;
    if (
      rawRepos !== undefined &&
      (!Array.isArray(rawRepos) || rawRepos.length !== config.repos.length)
    )
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        UNREADABLE_RECORD_MESSAGE,
      );
    if (!servesEveryMemberId(config.repos))
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        "Couldn't create this worktree in the background service. A repository in this project has an ID it can't use.",
      );
    if (config.sourceRepoPath !== undefined)
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree in a project with a source repository is unavailable here.',
      );
    if (
      params.includedRepositoryIds?.length === 0 &&
      params.baseBranch !== undefined
    )
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree with no repositories from a base branch is unavailable here.',
      );
    const selection = resolveWorktreeCreationSelection(
      selectionFields,
      'multi-repo',
    );
    if (
      selection.branch.kind === 'existing' &&
      params.includedRepositoryIds?.length === 0
    )
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree with no repositories on an existing branch is unavailable here.',
      );
    await refuseSandbox();
    const prepared = await prepareMultiRepoCreate(
      {
        workspaceId,
        configuredRepos: config.repos,
        ...(params.includedRepositoryIds !== undefined && {
          includedRepoIds: params.includedRepositoryIds,
        }),
        explicitBranch:
          selection.branch.kind === 'new' ? selection.branch.branchName : null,
        existingBranch:
          selection.branch.kind === 'existing'
            ? selection.branch.branchName
            : null,
        baseBranch:
          selection.base.kind === 'branch' ? selection.base.baseBranch : null,
      },
      phaseAGit(workspaceId, context),
    ).catch(refuseUnreadableRecord);
    await Promise.all(
      prepared.probes.map((probe) =>
        options.git.repositoryKey({ workspaceId, repoId: probe.repoId }),
      ),
    ).catch(refuseUnreadableRecord);
    const { entries } = await binding.index.read();
    const projectName =
      entries.find((entry) => entry.id === workspaceId)?.name ?? workspaceId;
    return {
      kind: 'multi-repo',
      manifest,
      projectName,
      ...(params.includedRepositoryIds !== undefined && {
        includedRepoIds: params.includedRepositoryIds,
      }),
      prepared,
      scopeCheck: {
        admitted: multiRepoCreateScope(
          null,
          config.repos,
          params.includedRepositoryIds,
        ),
        read: async () => {
          const read = await binding.readManifest(workspaceId);
          const detail = options.normalizeWorkspaceConfig(read);
          if (read.authority !== 'ok' || detail.authority === 'unreadable')
            throw new Error("This project's settings couldn't be read.");
          return {
            owner: read.document.owner === undefined ? null : 'organization',
            repos: detail.config.repos,
          };
        },
      },
    };
  };

  const refuseSandbox = async (): Promise<void> => {
    let enabled: boolean;
    try {
      enabled = await options.readSandboxEnabled();
    } catch (error) {
      throw new WorktreeCreationRefusedError(
        'configuration-unavailable',
        "Couldn't read the app's sandbox setting. Try again.",
        { cause: error },
      );
    }
    if (enabled)
      refuseUnserved(
        { reason: 'field-unserved', field: 'localSandbox' },
        'Creating a sandboxed worktree is unavailable here.',
      );
  };

  const ownsReservation = (
    rows: readonly CreateRow[],
    ref: CreatedWorktreeIncarnation,
    operationId: string,
  ): boolean => {
    const matches = rows.filter((row) => row.uuid === ref.uuid);
    const [row] = matches;
    return (
      matches.length === 1 &&
      row !== undefined &&
      removesReservedWorktree(row, ref) &&
      row.creation?.operationId === operationId &&
      (row.creation.state === 'pending' ||
        row.creation.state === 'recovery-required')
    );
  };

  const runnerDecisions = (
    workspaceId: string,
    state: CreateState,
    incarnation: CreatedWorktreeIncarnation,
  ): Pick<
    WorktreeCreateDecisions<DaemonCreateTypes>,
    'applyReservedWorktreeRecord' | 'applyWorktreeSetupRecord'
  > => ({
    applyReservedWorktreeRecord: (reserved, decision) => {
      const recovering =
        decision.kind === 'worktree.create.phase' && decision.recoveryRequired;
      const write = writeList(workspaceId, (rows) => {
        if (
          state.undo &&
          !ownsReservation(rows, incarnation, state.undo.operationId)
        ) {
          if (!recovering) throw new Error('The worktree reservation changed.');
          return { rows: null, result: false };
        }
        const next = applyReservedWorktreeRecordTo(
          rows,
          {
            uuid: reserved.worktreeId,
            createdAt: reserved.createdAt,
          },
          decision,
        );
        if ('refusal' in next)
          throw new WorktreeCreationRefusedError(
            next.refusal.reason,
            'This branch is already in use.',
          );
        return {
          rows: next.updated ? next.worktrees : null,
          result: next.updated,
        };
      });
      return recovering
        ? write.catch((error: unknown) => {
            if (!isW5Refusal(error)) state.recoveryWriteFailed = error;
            throw error;
          })
        : write;
    },
    applyWorktreeSetupRecord: (_recordTarget, decision) =>
      writeList(workspaceId, (rows) => {
        if (
          state.undo &&
          !ownsReservation(rows, incarnation, state.undo.operationId)
        )
          throw new Error('The worktree reservation changed.');
        return applySetupToReservedRow(rows, incarnation, decision);
      }),
  });

  const singleRepoKind = (
    call: CreateCall,
    admitted: SingleRepoAdmitted,
  ): CreateKind => {
    const { workspaceId, context, requestedBranch } = call;
    const { referenceRepoPath, existingBranch, base } = admitted;
    return {
      probeRepositoryPaths: [referenceRepoPath],
      checkouts: (displayName) => [
        {
          repositoryPath: referenceRepoPath,
          checkoutPath: options.checkoutPath(
            workspaceId,
            admitted.manifest,
            displayName,
          ),
        },
      ],
      rowFields: { ...(base && { trackedBaseBranch: base.trackedBranch }) },
      repositoryScope: () => ({}),
      worktreeFolder: () => undefined,
      ...(requestedBranch === null && {
        isCandidateUsable: (displayName: string): Promise<boolean> =>
          options.git.isBranchNameAvailable(
            call.scope(randomUUID()),
            call.defaultBranch(displayName),
            context,
          ),
      }),
      expectedRepository: referenceRepoPath,
      rootCheckoutPath: (worktree, displayName) =>
        worktree.creation?.checkouts[0]?.checkoutPath ??
        options.checkoutPath(workspaceId, admitted.manifest, displayName),
      reservedCheckouts: (target, rootCheckoutPath) => [
        {
          target,
          repositoryPath: referenceRepoPath,
          checkoutPath: rootCheckoutPath,
        },
      ],
      createdBranches: (
        target,
        createdBranchName,
        _createdRepoBranches,
        createdTargets,
      ) => {
        const tip = createdTargets.get(WORKSPACE_ROOT_REPO_ID);
        return createdBranchName !== null && tip !== undefined
          ? [{ scope: { workspaceId }, branch: createdBranchName, tip, target }]
          : [];
      },
      run: ({
        claim,
        worktree,
        target,
        checkoutPath,
        ports,
        state,
        shouldContinue,
        cancelled,
      }) =>
        runSingleRepoCreation<DaemonCreateTypes, CreateRunResult>(
          {
            decisions: runnerDecisions(workspaceId, state, {
              uuid: claim.worktreeId,
              createdAt: worktree.createdAt,
            }),
            git: {
              add: async (addTarget, branch, mode) => {
                try {
                  const added = await ports.git.add(addTarget, branch, mode);
                  state.added.push({
                    target: addTarget,
                    repositoryPath: referenceRepoPath,
                    checkoutPath,
                    commit: ports.createdTargets.get(WORKSPACE_ROOT_REPO_ID),
                  });
                  return added;
                } catch (error) {
                  state.addFailed =
                    error instanceof Error ? error : new Error(String(error));
                  throw error;
                }
              },
            },
            branchFacts: {
              suggestedExists: () =>
                Promise.reject(new Error('A suggested branch is not served.')),
              assertCreatable: () =>
                Promise.reject(new Error('A suggested branch is not served.')),
              reresolveExactBase: () =>
                Promise.reject(new Error('An exact base is not served.')),
            },
            dirs: {
              prepareParent: async (dirTarget) => {
                try {
                  await ports.dirs.prepareParent(dirTarget);
                } catch (error) {
                  const row = await readRow(
                    workspaceId,
                    claim.worktreeId,
                  ).catch((readError: unknown) => {
                    options.warn?.('worktree_create_parent_reread_failed', {
                      error: errorMessage(readError),
                    });
                    throw error;
                  });
                  if (row === undefined || row.createdAt !== worktree.createdAt)
                    await cancelled(null);
                  throw error;
                }
              },
            },
            lifecycle: {
              shouldContinue,
              cancelled,
              afterCheckout: () => Promise.resolve(),
              deferCodeGraphRefresh: () => undefined,
              beforeGitReady: () => Promise.resolve(),
              beginReadyProjection: () => undefined,
              ready: () => Promise.resolve({ started: false }),
              failed: ({ error }) =>
                options.warn?.('worktree_create_setup_failed', {
                  error: error.message,
                }),
              failureHealthIssue: (error) =>
                setupFailureHealthIssue(checkoutPath, error),
              storageFailure: (error) =>
                error instanceof WorktreeRegistryUnreadableError
                  ? 'unreadable'
                  : undefined,
              isStorageUnavailable: (error) =>
                error instanceof WorktreeRegistryUnreadableError,
              ...answerPorts(call, state, claim.worktreeId),
            },
          },
          {
            target,
            createdAt: worktree.createdAt,
            reservedBranchName: worktree.branchName,
            existingBranch,
            suggestedBranch: null,
            requestedBranch,
            base,
            reresolveExactBase: false,
            deferred: call.deferred,
          },
        ),
    };
  };

  const multiRepoKind = (
    call: CreateCall,
    admitted: MultiRepoAdmitted,
  ): CreateKind => {
    const { workspaceId, context, requestedBranch } = call;
    const { prepared } = admitted;
    const pathApi = path[options.pathFlavor];
    const join = (...parts: string[]): string => pathApi.join(...parts);
    const rootPath = (displayName: string): string =>
      options.checkoutPath(workspaceId, admitted.manifest, displayName);
    const groupOf = (
      target: WorktreeCreateTarget,
    ): IncludedCheckoutGroup<MultiRepoMember> | undefined =>
      prepared.groups.find((group) => group.dirName === target.repoId);
    const repositoryOf = (target: WorktreeCreateTarget): string | undefined =>
      groupOf(target)?.repoPath;
    const isNameFree = (
      target: WorktreeCreateTarget,
      branch: string,
    ): Promise<boolean> =>
      options.git.isBranchNameAvailable(target, branch, context);
    return {
      probeRepositoryPaths: [
        ...new Set(prepared.probes.map((probe) => probe.repoPath)),
      ],
      checkouts: (displayName) =>
        reservationCheckouts(prepared, displayName, {
          root: rootPath,
          group: (name, dirName) => join(rootPath(name), 'repos', dirName),
        }),
      rowFields: {
        ...(admitted.includedRepoIds && {
          includedRepoIds: [...admitted.includedRepoIds],
        }),
        ...(prepared.trackedRepoBaseBranches && {
          trackedRepoBaseBranches: { ...prepared.trackedRepoBaseBranches },
        }),
      },
      worktreeFolder: (rootCheckoutPath) => rootCheckoutPath,
      repositoryScope: (repositoryPath) => {
        const group = prepared.groups.find((candidate) =>
          sameRepositoryPath(candidate.repoPath, repositoryPath),
        );
        return group ? { repoId: group.dirName } : {};
      },
      ...(requestedBranch === null && {
        isCandidateUsable: (displayName: string): Promise<boolean> =>
          nameFreeInEveryRepository(
            phaseAGit(workspaceId, context),
            prepared.probes,
            call.defaultBranch(displayName),
          ),
      }),
      expectedRepository: repositoryOf,
      rootCheckoutPath: (_worktree, displayName) => rootPath(displayName),
      reservedCheckouts: (target, rootCheckoutPath) =>
        prepared.groups.map((group) => ({
          target: { ...target, repoId: group.dirName },
          repositoryPath: group.repoPath,
          checkoutPath: join(rootCheckoutPath, 'repos', group.dirName),
        })),
      createdBranches: (
        target,
        _rootBranch,
        createdRepoBranches,
        createdTargets,
      ) =>
        cancelledCreateBranches(
          prepared,
          createdRepoBranches ?? new Map<string, string>(),
          createdTargets,
        ).map(({ repoId, branchName, tip }) => ({
          scope: { workspaceId, repoId },
          branch: branchName,
          tip,
          target: { ...target, repoId },
        })),
      run: async ({
        claim,
        worktree,
        target,
        checkoutPath,
        ports,
        state,
        shouldContinue,
        cancelled,
      }) => {
        const cancelIfGone = async (): Promise<boolean> => {
          if (
            state.cancelled !== undefined ||
            state.recovery !== undefined ||
            (await shouldContinue())
          )
            return false;
          await cancelled(null, new Map<string, string>());
          return true;
        };
        if (await cancelIfGone())
          throw new Error('Worktree setup was cancelled');
        const addedAt = (
          addTarget: WorktreeCreateTarget,
        ): WorktreeCreateAddedCheckout => {
          const group = groupOf(addTarget);
          if (!group)
            throw new Error('This checkout is not part of the reservation.');
          return {
            target: addTarget,
            repositoryPath: group.repoPath,
            checkoutPath: join(checkoutPath, 'repos', group.dirName),
            commit: ports.createdTargets.get(group.dirName),
          };
        };
        const decisions = runnerDecisions(workspaceId, state, {
          uuid: claim.worktreeId,
          createdAt: worktree.createdAt,
        });
        try {
          return await runMultiRepoCreation<
            DaemonCreateTypes,
            CreateRunResult,
            DaemonWorktreeRootIssue
          >(
            {
              decisions,
              git: {
                add: async (addTarget, branch, mode) => {
                  try {
                    const added = await ports.git.add(addTarget, branch, mode);
                    state.added.push(addedAt(addTarget));
                    return added;
                  } catch (error) {
                    state.addFailed =
                      error instanceof Error ? error : new Error(String(error));
                    throw error;
                  }
                },
              },
              branchFacts: {
                suggestedExists: () =>
                  Promise.reject(
                    new Error('A create here names no suggested branch.'),
                  ),
                assertCreatable: () =>
                  Promise.reject(
                    new Error('A create here names no suggested branch.'),
                  ),
                existsAfterFetch: (factTarget, branch) =>
                  ports.branchFacts.existsAfterFetch(factTarget, branch),
                sharedAvailableName: (targets, name) =>
                  sharedAvailableBranchName(targets, name, isNameFree),
              },
              dirs: {
                ...ports.dirs,
                createEmptyRoot: async (root) => {
                  const undo = state.undo;
                  if (!undo) return ports.dirs.createEmptyRoot(root);
                  if ((await ports.locate(root)).path !== checkoutPath)
                    throw new Error('The worktree location changed.');
                  const folders = [checkoutPath];
                  if (prepared.groups.length)
                    folders.push(join(checkoutPath, 'repos'));
                  for (const folder of folders) {
                    const identity = await claimWorktreeMetadataDirectory(
                      folder,
                      undefined,
                      true,
                    );
                    undo.directories.push({ path: folder, identity });
                  }
                },
              },
              rootFiles: ports.rootFiles,
              lifecycle: {
                shouldContinue,
                cancelled,
                afterCheckout: () => Promise.resolve(),
                deferCodeGraphRefresh: () => undefined,
                beforeGitReady: () => Promise.resolve(),
                beginReadyProjection: () => undefined,
                ready: () => Promise.resolve({ started: false }),
                failed: ({ error }) =>
                  options.warn?.('worktree_create_setup_failed', {
                    error: error.message,
                  }),
                failureHealthIssue: (error) =>
                  setupFailureHealthIssue(checkoutPath, error),
                rootFailureHealthIssue: (error) =>
                  setupFailureHealthIssue(checkoutPath, error),
                storageFailure: (error) =>
                  error instanceof WorktreeRegistryUnreadableError
                    ? 'unreadable'
                    : undefined,
                isStorageUnavailable: (error) =>
                  error instanceof WorktreeRegistryUnreadableError,
                ...answerPorts(call, state, claim.worktreeId),
              },
            },
            {
              ref: {
                workspaceId,
                worktreeId: claim.worktreeId,
                createdAt: worktree.createdAt,
              },
              reservedBranchName: worktree.branchName,
              existingBranch: prepared.existingBranch,
              suggestedBranch: null,
              requestedBranch,
              explicitBranch: prepared.explicitBranch,
              baseWorktreeName: null,
              projectName: admitted.projectName,
              members: multiRepoMemberCheckouts(
                prepared,
                workspaceId,
                claim.worktreeId,
              ),
              root: { target },
              trackedBase: prepared.trackedRepoBaseBranches !== undefined,
              repairRoot: false,
              restoreClaudeMd: true,
              sourceFailure: () => undefined,
              snapshotRefusalCode: () => undefined,
              ...(prepared.trackedRepoBaseBranches && {
                trackedRepoBaseBranches: prepared.trackedRepoBaseBranches,
              }),
              deferred: false,
              scope: admitted.scopeCheck,
            },
          );
        } catch (error) {
          await cancelIfGone().catch((checkError: unknown) => {
            options.warn?.('worktree_create_root_cancel_check_failed', {
              error: errorMessage(error),
            });
            throw checkError;
          });
          throw error;
        }
      },
    };
  };

  const create = async (
    params: CoreWorktreeCreateParams,
    admitted: Admitted,
    context: CanopyHandlerContext,
    commitOptions: W5CommitOptions,
    attempt: W5KeyedAttempt,
  ): Promise<CreateOutcome> => {
    const { workspaceId } = params;
    const requestedBranch =
      admitted.kind === 'multi-repo'
        ? (admitted.prepared.existingBranch ?? admitted.prepared.explicitBranch)
        : (admitted.existingBranch ?? admitted.explicitBranch);
    const timestamp = Date.now();
    const defaultBranch = (displayName: string): string =>
      makeDefaultWorktreeBranchName(displayName, timestamp);
    const operationId = commitOptions.reservationId ?? randomUUID();
    const scope = (worktreeId: string): WorktreeCreateTarget => ({
      workspaceId,
      worktreeId,
    });

    const stoppedEarly = stopKind(context);
    if (stoppedEarly !== undefined)
      throw attempt.validationError(
        new CanopyOperationError({
          kind: stoppedEarly,
          message: 'The worktree create was stopped before it began.',
          retry: { kind: 'never' },
        }),
      );
    let effectsStarted = false;
    const keyed: W5KeyedAttempt = {
      ...attempt,
      beforeEffects: () => {
        effectsStarted = true;
        context.markDispatched?.();
        attempt.beforeEffects();
      },
      confirmEffectsAbsent: (error) => {
        effectsStarted = false;
        return attempt.confirmEffectsAbsent(error);
      },
    };

    const deferred = params.setup === 'deferred';
    const call: CreateCall = {
      workspaceId,
      operationId,
      context,
      deferred,
      requestedBranch,
      scope,
      defaultBranch,
    };
    const kind =
      admitted.kind === 'multi-repo'
        ? multiRepoKind(call, admitted)
        : singleRepoKind(call, admitted);

    const reservationPorts =
      createWorktreeCreateReservationPorts<DaemonCreateTypes>({
        workspaceId,
        generateName: (taken) => options.naming.generateName(taken),
        isStorageClean: (worktreeId) =>
          options.naming.isStorageClean(workspaceId, worktreeId),
        prepareMetadataDir: async (worktreeId, displayName) => {
          const metadataDir = options.metadataDir(
            workspaceId,
            worktreeId,
            displayName,
          );
          await mkdir(dirname(metadataDir), { recursive: true });
          return {
            metadataDir,
            claim: (
              onReserved,
              captureIdentity,
            ): Promise<WorktreeMetadataIdentity | undefined> =>
              claimWorktreeMetadataDirectory(
                metadataDir,
                onReserved,
                captureIdentity,
              ),
          };
        },
        keyed: true,
        readWithoutRemovalCleanup: true,
        readList: () => readList(workspaceId),
        readListDetailed: async () => {
          try {
            return { authority: 'ok', worktrees: await readList(workspaceId) };
          } catch {
            return { authority: 'unreadable', worktrees: [] };
          }
        },
        collectReservedNames: (rows, probe) =>
          options.naming.collectReservedNames(
            workspaceId,
            rows,
            probe
              ? {
                  repositoryPaths: kind.probeRepositoryPaths,
                  reserveBranchNames: false,
                }
              : undefined,
            context,
          ),
        nameOf: (row) => worktreeNameOf(row),
        isClaimableName: (name) => options.naming.isClaimableName(name),
        withListLock: (body) => body(),
        buildWorktree: (worktreeId, displayName) => ({
          uuid: worktreeId,
          displayName,
          branchName: requestedBranch ?? defaultBranch(displayName),
          createdAt: new Date().toISOString(),
          setupPhase: 'git-pending',
          replica: { state: 'never-recorded' },
          creation: {
            operationId,
            state: 'pending',
            phase: 'reserved',
            checkouts: kind.checkouts(displayName),
          },
          ...kind.rowFields,
        }),
        withCapturedKeys: (_worktreeId, _displayName, body) => body(),
        ...(kind.isCandidateUsable && {
          isCandidateUsable: kind.isCandidateUsable,
        }),
        isRegisteredCheckoutPath: (repositoryPath, checkoutPath) =>
          options.git.checkoutRegistered(
            {
              ...scope(randomUUID()),
              ...kind.repositoryScope(repositoryPath),
            },
            checkoutPath,
            context,
          ),
        readSandboxEnabled: async () => {
          await refuseSandbox();
          return false;
        },
        commitBoundary: (reserve) => reserve(),
        isLocalSandboxRefusal: () => false,
        applyReservation: (
          reservedWorkspaceId,
          decision,
          _preconditions,
          beforeWrite,
        ) =>
          writeList(
            reservedWorkspaceId,
            (rows) => {
              const next = applyWorktreeCreationReservationTo(rows, decision);
              if ('refusal' in next)
                throw new WorktreeCreationRefusedError(
                  next.refusal.reason,
                  next.refusal.reason === 'branch-reserved'
                    ? `Branch name "${next.refusal.branchName}" is already in use`
                    : 'This worktree folder is already reserved.',
                );
              return {
                rows: next.status === 'collision' ? null : next.worktrees,
                result: { status: next.status },
              };
            },
            { markPublicationStarted: beforeWrite },
          ),
      });

    let reservation: WorktreeReservation<
      DaemonCreateTypes,
      MetadataWorktreeClaim
    >;
    try {
      reservation = await reserveWorktreeCreation(reservationPorts, {
        workspaceId,
        ...(params.worktreeId !== undefined && {
          claimedWorktreeId: params.worktreeId,
        }),
        keyed,
        ...(admitted.kind === 'multi-repo' && { scope: admitted.scopeCheck }),
      });
    } catch (error) {
      if (!effectsStarted)
        throw attempt.validationError(
          error instanceof Error ? error : new Error(String(error)),
        );
      throw error instanceof W5CommitRefusedError && !isW5CommitRefusal(error)
        ? error
        : recoveryRequired(error);
    }
    const { claim, worktree } = reservation;
    const target = scope(claim.worktreeId);
    const ref = { uuid: claim.worktreeId, createdAt: worktree.createdAt };
    const checkoutPath = kind.rootCheckoutPath(worktree, claim.displayName);

    const setupContext = deferred ? detached(context) : context;
    const ports = lifecycleHost.forCall(setupContext, kind.expectedRepository);
    const internal = options.undoesFailure?.(context) === true;
    const state: CreateState = {
      added: [],
      ...(internal && { undo: { operationId, directories: [] } }),
    };
    const active = destinations.getStore();
    const destination =
      active?.key === params._meta.idempotencyKey &&
      active.workspaceId === workspaceId
        ? active
        : undefined;

    const recordRecovery = async (cause: Error): Promise<void> => {
      state.recovery = cause;
      try {
        await writeList(workspaceId, (rows) => {
          const next = applyReservedWorktreeRecordTo(rows, ref, {
            kind: 'worktree.create.phase',
            phase: undefined,
            recoveryRequired: true,
            healthIssue: setupFailureHealthIssue(checkoutPath, cause),
          });
          if ('refusal' in next || !next.updated)
            return { rows: null, result: undefined };
          return { rows: next.worktrees, result: undefined };
        });
      } catch (error) {
        if (!isW5Refusal(error)) state.recoveryWriteFailed = error;
      }
    };

    const shouldContinue = async (): Promise<boolean> => {
      if (stopKind(setupContext) !== undefined) return false;
      const row = await readRow(workspaceId, claim.worktreeId);
      return (
        row !== undefined &&
        row.createdAt === worktree.createdAt &&
        (!internal ||
          (isCreateRow(row) && row.creation?.operationId === operationId))
      );
    };

    const removeMetadata = (): Promise<void> =>
      rm(claim.metadataDir, { recursive: true, force: true }).catch(
        (error: unknown) =>
          options.warn?.('worktree_create_cancel_metadata_kept', {
            error: errorMessage(error),
          }),
      );

    const cancelled = async (
      createdBranchName: string | null,
      createdRepoBranches?: ReadonlyMap<string, string>,
    ): Promise<void> => {
      if (internal) {
        state.recovery = new Error('The worktree reservation was lost.');
        return;
      }
      const stopped = stopKind(setupContext);
      const quiet = detached(setupContext);
      const current = await readRow(workspaceId, claim.worktreeId);
      if (current !== undefined && current.createdAt !== worktree.createdAt) {
        state.cancelled = stopped ?? 'cancelled';
        return;
      }
      if (state.addFailed) {
        if (current !== undefined) return recordRecovery(state.addFailed);
        for (const reserved of kind.reservedCheckouts(target, checkoutPath))
          await options.lifecycle
            .removeAddedCheckout(reserved, quiet)
            .catch((error: unknown) =>
              options.warn?.('worktree_create_cancel_remove_failed', {
                error: errorMessage(error),
              }),
            );
        const folder = kind.worktreeFolder(checkoutPath);
        if (folder !== undefined)
          await rm(folder, { recursive: true, force: true }).catch(
            (error: unknown) =>
              options.warn?.('worktree_create_cancel_remove_failed', {
                error: errorMessage(error),
              }),
          );
        await removeMetadata();
        state.cancelled = stopped ?? 'cancelled';
        return;
      }
      const folder = kind.worktreeFolder(checkoutPath);
      if (destination && folder !== undefined)
        try {
          await assertHoldsOnly(folder, state.added);
        } catch (error) {
          return recordRecovery(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      for (const added of [...state.added].reverse()) {
        try {
          await options.lifecycle.removeAddedCheckout(
            added,
            quiet,
            destination === undefined,
          );
        } catch (error) {
          return recordRecovery(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
      if (folder !== undefined)
        try {
          if (destination) await removeEmptyFolder(folder);
          else await rm(folder, { recursive: true, force: true });
        } catch (error) {
          return recordRecovery(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      const createdBranches =
        current !== undefined && stopped !== undefined
          ? kind.createdBranches(
              target,
              createdBranchName,
              createdRepoBranches,
              ports.createdTargets,
            )
          : [];
      if (createdBranches.length > 0) {
        const preference = await options
          .deleteBranchOnArchive()
          .catch((): WorktreeCreateBranchDeletePreference => 'unknown');
        if (preference === 'on')
          for (const created of createdBranches) {
            const expected =
              typeof kind.expectedRepository === 'string'
                ? kind.expectedRepository
                : kind.expectedRepository(created.target);
            const same =
              expected !== undefined &&
              (await ports
                .isRepository(created.target, expected)
                .catch(() => false));
            if (!same) {
              options.warn?.('worktree_create_cancel_branch_kept', {
                error: 'The repository changed since the add.',
              });
              continue;
            }
            await options.lifecycle
              .workerInstruction(
                'worker.git.branch.delete',
                {
                  scope: created.scope,
                  branch: created.branch,
                  deletion: { kind: 'forceAtTip', tip: created.tip },
                },
                quiet,
                WORKER_GIT_GRANTS.write,
              )
              .catch((error: unknown) =>
                options.warn?.('worktree_create_cancel_branch_kept', {
                  error: errorMessage(error),
                }),
              );
          }
      }
      try {
        await writeList(workspaceId, (rows) => {
          const kept = rows.filter((row) => !removesReservedWorktree(row, ref));
          return {
            rows: kept.length === rows.length ? null : kept,
            result: undefined,
          };
        });
      } catch (error) {
        return recordRecovery(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      await removeMetadata();
      state.cancelled = stopped ?? 'cancelled';
    };

    const undoFailure = async (
      undo: NonNullable<CreateState['undo']>,
    ): Promise<void> => {
      if (state.added.length > 0) return;
      const beforeAttempt = async (): Promise<
        { result: false } | undefined
      > => {
        if (
          !ownsReservation(await readList(workspaceId), ref, undo.operationId)
        )
          return { result: false };
        for (const reserved of kind.reservedCheckouts(target, checkoutPath)) {
          const absent = await lstat(reserved.checkoutPath).then(
            () => false,
            (error: unknown) => isRecord(error) && error.code === 'ENOENT',
          );
          if (!absent) return { result: false };
          if (
            await options.git.checkoutRegistered(
              reserved.target,
              reserved.checkoutPath,
              context,
              reserved.repositoryPath,
            )
          )
            return { result: false };
        }
        return undefined;
      };
      const removed = await writeList<boolean>(
        workspaceId,
        async (rows) => {
          if (!ownsReservation(rows, ref, undo.operationId))
            return { rows: null, result: false };
          for (const folder of [...undo.directories].reverse())
            await removeEmptyWorktreeMetadataDirectory(
              folder.path,
              folder.identity,
            );
          await reservationPorts.claim.removeEmpty(claim);
          return {
            rows: rows.filter((row) => row.uuid !== ref.uuid),
            result: true,
          };
        },
        { beforeAttempt },
      );
      if (removed) state.cancelled = 'cancelled';
    };

    let response: CreateRunResult | undefined;
    try {
      response = await kind.run({
        call,
        claim,
        worktree,
        target,
        checkoutPath,
        ports,
        state,
        shouldContinue,
        cancelled,
      });
    } catch (error) {
      if (
        state.undo &&
        state.cancelled === undefined &&
        state.recovery === undefined &&
        state.recoveryWriteFailed === undefined
      ) {
        await undoFailure(state.undo).catch((undoError: unknown) =>
          options.warn?.('worktree_create_undo_failed', {
            error: errorMessage(undoError),
          }),
        );
      }
      if (state.recoveryWriteFailed !== undefined)
        throw recoveryOutcomeUnknown(state.recoveryWriteFailed);
      if (state.recovery) throw recoveryRequired(state.recovery);
      if (!internal && error instanceof WorktreeCreationRefusedError)
        throw error;
      if (state.cancelled === undefined) throw recoveryRequired(error);
    }
    if (destination && response !== undefined) {
      try {
        await destination.install(claim.worktreeId);
      } catch {
        await cancelled(null);
        if (state.recoveryWriteFailed !== undefined)
          throw recoveryOutcomeUnknown(state.recoveryWriteFailed);
        if (state.recovery) throw recoveryRequired(state.recovery);
        response = undefined;
      }
    }
    const outcome: CreateOutcome = response ?? {
      cancelled: state.cancelled ?? 'cancelled',
    };
    const scheduled = state.scheduled;
    let admission: WorktreeCreateDeferredAdmission | undefined;
    if (scheduled !== undefined) {
      try {
        if (options.deferredSetup === undefined)
          throw new Error('Deferred setups are not served here.');
        admission = await options.deferredSetup.admit({
          principalId: context.caller.principalId,
          clientInstanceId: context.caller.clientInstanceId,
          idempotencyKey: params._meta.idempotencyKey,
          fingerprint: createFingerprint(params),
          workspaceId,
          worktreeId: claim.worktreeId,
          createdAt: worktree.createdAt,
        });
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        await recordRecovery(cause);
        if (state.recoveryWriteFailed !== undefined)
          throw recoveryOutcomeUnknown(state.recoveryWriteFailed);
        throw recoveryRequired(cause);
      }
    }
    let saved: CreateOutcome;
    try {
      saved = await receiptCommit(
        {
          ...commitOptions,
          locks: [{ kind: 'list', path: listLockPath(workspaceId) }],
        },
        outcome,
      );
    } catch (error) {
      if (admission !== undefined) {
        await recordRecovery(
          error instanceof Error ? error : new Error(String(error)),
        );
        await admission.abandon().catch((abandonError: unknown) =>
          options.warn?.('worktree_create_deferred_abandon_failed', {
            error: errorMessage(abandonError),
          }),
        );
      }
      throw error;
    }
    if (admission !== undefined && scheduled !== undefined)
      admission.start(async (): Promise<WorktreeCreateDeferredSettlement> => {
        try {
          const settled = await scheduled();
          if (
            state.recovery !== undefined ||
            state.recoveryWriteFailed !== undefined ||
            settled === WORKTREE_CREATE_NEEDS_REPAIR
          )
            return { state: 'failed' };
          if (settled === null)
            return {
              state: state.cancelled === undefined ? 'failed' : 'cancelled',
            };
          return { state: 'ready', branchName: settled };
        } catch {
          return state.cancelled !== undefined &&
            state.recovery === undefined &&
            state.recoveryWriteFailed === undefined
            ? { state: 'cancelled' }
            : { state: 'failed' };
        }
      });
    return saved;
  };

  const readList = async (workspaceId: string): Promise<CreateRow[]> => {
    const read = await binding.worktreeList.read(workspaceId);
    if (read.authority === 'absent') return [];
    if (read.authority !== 'ok' || !read.complete)
      throw new WorktreeRegistryUnreadableError();
    return createRows(read.worktrees);
  };

  const receiptCommit = async (
    commitOptions: W5CommitOptions,
    outcome: CreateOutcome,
  ): Promise<CreateOutcome> => {
    let decided = false;
    try {
      return await binding.store.withCommit(commitOptions, () => {
        setW5CommitOutcome(outcome);
        decided = true;
        return Promise.resolve(outcome);
      });
    } catch (error) {
      if (
        !decided ||
        error instanceof W5CommitRefusedError ||
        error instanceof W5FileWriteRefusedError ||
        error instanceof W5RevisionConflictError
      )
        throw error;
      throw completionOutcomeUnknown(error);
    }
  };

  const toWire = (error: unknown): unknown => {
    if (error instanceof WorktreeCreationRefusedError)
      return toCoreLifecycleWireError(
        definition,
        'core.worktree',
        worktreeCreationWireRefusal(error),
      );
    if (error instanceof CoreWorkspaceAddressRefusedError) {
      if (error.reason === 'not-found')
        return new CanopyOperationError(
          {
            kind: 'not_found',
            code: 'core.worktree.notFound',
            message: error.message,
            retry: { kind: 'never' },
          },
          error,
        );
      if (error.reason === 'index-unavailable')
        return new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.worktree.invalidState',
            message: error.message,
            details: { reason: 'index-unavailable' },
            retry: { kind: 'after_refresh', resource: 'core.worktree.list' },
          },
          error,
        );
      if (error.reason === 'duplicate-workspace')
        return new CanopyOperationError(
          {
            kind: 'invalid_argument',
            message: error.message,
            details: { reason: 'duplicate-workspace' },
            retry: { kind: 'never' },
          },
          error,
        );
      return toCoreWorkspaceMetadataWireError(definition, CREATE, error);
    }
    return toCoreLifecycleWireError(definition, 'core.worktree', error);
  };

  return defineRuntimeModule({
    name: CREATE,
    plane: 'core',
    ...(options.deferredSetup !== undefined && {
      schemaRevisions: { [CREATE]: CORE_WORKTREE_CREATE_SCHEMA_REVISION },
    }),
    ...(options.deferredSetup?.service !== undefined && {
      services: [options.deferredSetup.service],
    }),
    definitions: {
      queries: {},
      instructions: { [CREATE]: definition },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [CREATE]: async (
          params: CoreWorktreeCreateParams,
          context: CanopyHandlerContext,
        ): Promise<CoreWorktreeCreateResult> => {
          const releases: (() => void)[] = [];
          let admitted: Admitted | undefined;
          try {
            const outcome = await runKeyed(
              {
                caller: w5DaemonReceiptCaller(
                  context.caller.principalId,
                  'desktop',
                ),
                operation: CREATE,
                idempotencyKey: params._meta.idempotencyKey,
                parameters: createFingerprintParameters(params),
                admit: async () => {
                  admitted = await admit(params, context);
                  const release = await options.guard?.(
                    CREATE,
                    params,
                    context,
                  );
                  if (release) releases.push(release);
                },
                isPreEffectRefusal: (error) =>
                  isWorktreeCreationPreEffectRefusal(error) ||
                  error instanceof CoreWorkspaceAddressRefusedError ||
                  (typeof error === 'object' &&
                    error !== null &&
                    unservedErrors.has(error)),
              },
              decodeOutcome,
              (commitOptions, attempt) => {
                if (admitted === undefined)
                  throw new Error('The create was not admitted.');
                return create(
                  params,
                  admitted,
                  context,
                  commitOptions,
                  attempt,
                );
              },
            );
            if (
              'cancelled' in outcome &&
              outcome.cancelled === 'cancelled' &&
              options.undoesFailure?.(context) === true
            )
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                message:
                  "Couldn't create the worktree. Check whether Git kept the branch before starting a new run.",
                retry: { kind: 'never' },
              });
            if ('cancelled' in outcome)
              throw new CanopyOperationError({
                kind: outcome.cancelled,
                message:
                  outcome.cancelled === 'deadline_exceeded'
                    ? 'The worktree create passed its deadline and was undone.'
                    : 'The worktree create was cancelled and undone.',
                retry: { kind: 'never' },
              });
            return outcome.created;
          } catch (error) {
            if (error instanceof GitBranchWriteInterrupted)
              throw interruptedBeforeEffects(error, context);
            if (isUnreadableRecord(error))
              throw unserved(
                { reason: 'workspace-kind-unserved' },
                UNREADABLE_RECORD_MESSAGE,
              );
            throw toWire(error);
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
