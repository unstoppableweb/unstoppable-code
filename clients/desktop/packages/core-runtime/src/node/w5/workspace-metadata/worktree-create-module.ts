import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path, { dirname } from 'node:path';
import {
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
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

/*
 * `core.worktree.create` on the daemon's W5 host (CAN-10304 C1a): a keyed,
 * single-repository create run by C0's reservation ports and
 * `runSingleRepoCreation` over the daemon's lifecycle host. It serves the
 * launching desktop's proven peer only; Git runs before the answer, and no
 * setup script runs (as on the desktop's wire create).
 *
 * The keyed contract (the C1a PR's interface note):
 * - Created: the key is reserved once admission passes. Admission reads
 *   (the project, its settings, the sandbox choice, branch and base facts,
 *   including their fetches) are not effects.
 * - Freed: a refusal before the first effect, or one at the reservation
 *   after the metadata claim (the claim is removed and proved absent).
 * - Kept: from the first effect (the metadata claim). A Git failure after
 *   it answers `core.worktree.recoveryRequired`; a cancel or a passed
 *   deadline after it removes what this create made and saves `cancelled`
 *   or `deadline_exceeded` for the key.
 * - Unknown: a receipt commit that fails after its work, other than a W5
 *   refusal, answers `unavailable` with `same_idempotency_key`.
 * - Overlap: the key while its attempt runs answers in-progress.
 * - Deadline: the dispatcher's signal or `metadata.deadlineAt`, whichever
 *   comes first.
 */

/** The daemon-hosted worktree create operation (CAN-10304). */
export const W5_HOSTED_WORKTREE_CREATE_OPERATIONS: readonly string[] = [
  'core.worktree.create',
];

const CREATE = 'core.worktree.create';

/** `deleteBranchOnArchive` as read at cancel time; `unknown` keeps branches. */
export type WorktreeCreateBranchDeletePreference = 'on' | 'off' | 'unknown';

/**
 * A checkout this call's add made, as the create reserved and the add
 * resolved it: the exact paths a cancel removes, never recomputed from a row
 * (heron, after W2 and C0 R3).
 */
export interface WorktreeCreateAddedCheckout {
  readonly target: WorktreeCreateTarget;
  /** The repository the add ran in (host path). */
  readonly repositoryPath: string;
  /** The checkout folder the add made (host path). */
  readonly checkoutPath: string;
}

/** A listed row, as the name reservations read it. */
export interface WorktreeCreateListedRow {
  readonly uuid: string;
  readonly displayName: string;
  readonly branchName: string;
  /** Links that still hold their names under the checkouts root. */
  readonly compatibilitySymlinks?: readonly { readonly path: string }[];
}

export interface W5HostedWorktreeCreateModuleOptions extends W5DaemonMetadataBindingOptions {
  /** The daemon's instruction guard, acquired once a new key is admitted. */
  readonly guard?: RuntimeInstructionGuard;
  /**
   * The sidebar group reconcile's host, as the settings module takes it:
   * every list write a create makes reconciles the groups, as the desktop's
   * list writer does (CAN-9912).
   */
  readonly sidebarGroupHost?: W5WorktreeSidebarGroupHost;
  /** The Work Entry host; a create reads only its Bot sidecar root. */
  readonly workEntries?: W5WorkEntryHostDeps;
  /**
   * The lifecycle host's daemon reach; the row decisions and the receipts
   * are this module's. `removeAddedCheckout` removes exactly the checkout
   * this call's add made, at its recorded paths, as the call's caller and
   * without the dispatcher (whose guard refuses `worker.git.worktree.remove`
   * on the wire, CAN-9221). It reads no row, so a cancel after the row was
   * deleted still removes the checkout. Only the create's cancel calls it.
   */
  readonly lifecycle: Omit<
    DaemonWorktreeLifecycleHostOptions,
    'updateRow' | 'getReceiptStore' | 'rootFiles'
  > & {
    removeAddedCheckout(
      checkout: WorktreeCreateAddedCheckout,
      context: CanopyHandlerContext,
    ): Promise<void>;
  };
  /** Admission's branch and base reads, in the add's repository. */
  readonly git: Pick<
    RecordedWorkerGitHosts,
    | 'isBranchNameAvailable'
    | 'isValidBranchName'
    | 'repositoryKey'
    | 'existingBranchFacts'
    | 'resolveBase'
    | 'checkoutRegistered'
  >;
  /** The workspace settings read, as the desktop normalizes `workspace.json`. */
  readonly normalizeWorkspaceConfig: WorkspaceConfigNormalizer['normalizeWorkspaceConfig'];
  /** The repository's reference checkout (a linked worktree's main repository). */
  resolveReferenceRepoPath(
    repoPath: string,
    context: CanopyHandlerContext,
  ): Promise<string>;
  /** The app-wide local sandbox Labs choice; on refuses the create. Throws an unreadable one. */
  readSandboxEnabled(): Promise<boolean>;
  /** Read at cancel time; anything but an `ok` read of `true` is `off` or `unknown`. */
  deleteBranchOnArchive(): Promise<WorktreeCreateBranchDeletePreference>;
  /** The worktree naming the desktop uses: its generator and claim shape. */
  readonly naming: {
    generateName(taken: Set<string>): string;
    isClaimableName(name: string): boolean;
    /**
     * Names reserved outside the list; with `probe`, Git's placements in its
     * repositories too, and with `reserveBranchNames` every local branch.
     * The probe's Git runs with the request's environment, as the admission
     * and the add do (CAN-10537).
     */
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
    /** Whether a claimed id's owned storage is clean. */
    isStorageClean(workspaceId: string, worktreeId: string): Promise<boolean>;
  };
  /** A new worktree's metadata directory (`worktree-data/…`) under the data root. */
  metadataDir(
    workspaceId: string,
    worktreeId: string,
    displayName: string,
  ): string;
  /**
   * A new worktree's checkout folder: `<checkouts root>/<displayName>`, the
   * add's own placement, with the root read from `manifest`, the
   * `workspace.json` document admission read (no second read).
   */
  checkoutPath(
    workspaceId: string,
    manifest: Record<string, unknown>,
    displayName: string,
  ): string;
}

/** The row a create writes; unknown fields of other rows ride along. */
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

/** A single-repository create's admission: everything refused before the key is used. */
interface SingleRepoAdmitted {
  readonly kind: 'single-repo';
  /** The `workspace.json` document admission read. */
  readonly manifest: Record<string, unknown>;
  readonly referenceRepoPath: string;
  readonly explicitBranch: string | null;
  readonly existingBranch: string | null;
  readonly base: WorktreeCreateBase | null;
}

/** A multi-repository create's admission (CAN-10304 C1b): phase A's checks, all passed. */
interface MultiRepoAdmitted {
  readonly kind: 'multi-repo';
  /** The `workspace.json` document admission read. */
  readonly manifest: Record<string, unknown>;
  /** Quoted when no shared branch name is free. */
  readonly projectName: string;
  /** The request's member selection, as given; recorded on the row. */
  readonly includedRepoIds?: readonly string[];
  readonly prepared: PreparedMultiRepoCreate<MultiRepoMember>;
  /** CAN-10719: the scope checked again before the reservation and promotion. */
  readonly scopeCheck: MultiRepoCreateScopeCheck;
}

type Admitted = SingleRepoAdmitted | MultiRepoAdmitted;

/** A reserved checkout: the repository its add runs in and its folder. */
interface CreateCheckout {
  readonly repositoryPath: string;
  readonly checkoutPath: string;
}

/** What a create call carries into its kind's parts. */
interface CreateCall {
  readonly workspaceId: string;
  readonly operationId: string;
  readonly context: CanopyHandlerContext;
  readonly requestedBranch: string | null;
  scope(worktreeId: string): WorktreeCreateTarget;
  defaultBranch(displayName: string): string;
}

/** What setup records as it runs, and what the answer reads. */
interface CreateState {
  added: WorktreeCreateAddedCheckout[];
  addFailed?: Error;
  cancelled?: CancelKind;
  /** Answer `core.worktree.recoveryRequired` with this cause. */
  recovery?: Error;
  /** A recovery write that failed without a W5 refusal: the outcome is unknown. */
  recoveryWriteFailed?: unknown;
}

/** The shared core's reservation and setup ports, given to a kind's runner. */
interface SharedCreate {
  readonly call: CreateCall;
  readonly claim: MetadataWorktreeClaim;
  readonly worktree: CreateRow;
  readonly target: WorktreeCreateTarget;
  /** The root checkout's reserved folder. */
  readonly checkoutPath: string;
  readonly ports: DaemonWorktreeLifecyclePorts;
  readonly state: CreateState;
  readonly shouldContinue: () => Promise<boolean>;
  readonly cancelled: (
    createdBranchName: string | null,
    createdRepoBranches?: ReadonlyMap<string, string>,
  ) => Promise<void>;
}

/**
 * A branch a cancelled create deletes, in its target's repository, only
 * while it still points at `tip`, the commit its add made it at (CAN-10710).
 */
interface CreatedBranch {
  readonly scope: { readonly workspaceId: string; readonly repoId?: string };
  readonly branch: string;
  readonly tip: string;
  /** The add's target, whose repository the delete checks first (review G1). */
  readonly target: WorktreeCreateTarget;
}

/** What one kind of project supplies to a create (CAN-10304 C1b). */
interface CreateKind {
  /** The repositories the name probe lists. */
  readonly probeRepositoryPaths: readonly string[];
  /** The reserved row's checkouts. */
  checkouts(displayName: string): CreateCheckout[];
  /** The reserved row's fields beyond the shared ones. */
  readonly rowFields: {
    readonly trackedBaseBranch?: string;
    readonly includedRepoIds?: string[];
    readonly trackedRepoBaseBranches?: Record<string, string>;
  };
  /**
   * The worktree's own folder a cancel removes once every added checkout is
   * gone: a multi-repository root (an empty root, `repos/`); none for a
   * single-repository create, whose root is its checkout.
   */
  worktreeFolder(rootCheckoutPath: string): string | undefined;
  /** The scope an add in `repositoryPath` runs under, beyond the worktree's. */
  repositoryScope(repositoryPath: string): { readonly repoId?: string };
  /** Whether a default name's branch is free, when no branch was requested. */
  readonly isCandidateUsable?: (displayName: string) => Promise<boolean>;
  /** The repository each add must run in (heron B1). */
  readonly expectedRepository:
    | string
    | ((target: WorktreeCreateTarget) => string | undefined);
  /** The worktree's root folder, as reserved. */
  rootCheckoutPath(worktree: CreateRow, displayName: string): string;
  /**
   * The checkouts a failed add may have left once its row is gone: this
   * call's reserved paths, removed best effort (osprey I1).
   */
  reservedCheckouts(
    target: WorktreeCreateTarget,
    rootCheckoutPath: string,
  ): WorktreeCreateAddedCheckout[];
  /**
   * The branches a cancel or deadline deletes: only ones this call's adds
   * created (`createdTargets`, by target id with the commit each add made its
   * branch at), each in its own repository.
   */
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

/** A cancel's answer, saved for the key. */
type CancelKind = 'cancelled' | 'deadline_exceeded';

/** What a kind's setup answers. */
type CreateRunResult = { readonly created: CoreWorktreeCreateResult };

/** What a keyed attempt saves: the created worktree or its cancel. */
type CreateOutcome = CreateRunResult | { readonly cancelled: CancelKind };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a stored row has the creation record a create reads, when it has one. */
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

/** The rows as a create reads them; a row it can't read refuses the list. */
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
          setupPhase: 'git-ready',
        },
      };
  }
  throw new Error('The saved worktree create outcome is unreadable.');
}

/** A refusal of something this host doesn't serve yet, before any effect. */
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
/** D25: a project record the recorded hosts' stricter checks reject. */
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

/** The request fields no create here serves yet, refused before any effect. */
const UNSERVED_FIELDS = [
  'suggestedBranch',
  'sidebarItemGroupId',
  'baseHeadSha',
  'targetId',
  'firstChat',
  'firstMessage',
] as const;

/** The fields only a multi-repository create serves (CAN-10304 C1b). */
const MULTI_REPO_ONLY_FIELDS = ['includedRepositoryIds'] as const;

function deadlinePassed(context: CanopyHandlerContext): boolean {
  const { deadlineAt } = context.metadata;
  return deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now();
}

/** Why the call stops, if it does: its signal or its deadline. */
function stopKind(context: CanopyHandlerContext): CancelKind | undefined {
  if (deadlinePassed(context)) return 'deadline_exceeded';
  if (context.signal.aborted) return 'cancelled';
  return undefined;
}

/**
 * `context` without its signal and deadline, for the cleanup a cancel runs:
 * an aborted call must still finish removing what it made.
 */
function detached(context: CanopyHandlerContext): CanopyHandlerContext {
  return {
    ...context,
    signal: new AbortController().signal,
    metadata: { ...context.metadata, deadlineAt: undefined },
  };
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The desktop's setup failure health issue (`createSetupFailureHealthIssue`). */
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

/**
 * A Git read stopped before the first effect, so the key was never kept: a
 * cancel or deadline answers as one, and an unavailable Git host may be
 * retried under the same key.
 */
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

/** A W5 store's own refusal, which proves the write didn't land. */
function isW5Refusal(error: unknown): boolean {
  return (
    error instanceof W5CommitRefusedError ||
    error instanceof W5FileWriteRefusedError ||
    error instanceof W5RevisionConflictError ||
    error instanceof WorktreeCreationRefusedError ||
    // Thrown before the write, so nothing landed.
    error instanceof WorktreeRegistryUnreadableError
  );
}

/**
 * A recovery write that failed without a refusal (osprey B2): the row may
 * still read pending, so the caller resends under the same key.
 */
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

/** A Git failure after the first effect: the key keeps it, repair cleans up. */
function recoveryRequired(error: unknown): CoreLifecycleRefusedError {
  return new CoreLifecycleRefusedError(
    'recovery-required',
    errorMessage(error),
    { kind: 'failed_precondition', retry: 'never', code: 'recoveryRequired' },
    error,
  );
}

/**
 * A receipt-carrying commit that failed without a refusal may have landed:
 * unknown, so the caller resends under the same key to read its answer.
 */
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

/** `core.worktree.create` on the daemon's W5 host (CAN-10304 C1a). */
export function createW5HostedWorktreeCreateModule(
  options: W5HostedWorktreeCreateModuleOptions,
): RuntimeModule {
  const readGrouping = options.sidebarGroupHost;
  // Built as the settings module builds them, over this binding's manifest.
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
      // The sidecar store keeps the last ports installed, process-wide: these
      // must equal the settings module's, whose daemon composition passes no
      // `warn`, so its sidecar warning is a no-op too.
      warn: (): void => undefined,
    });
  const binding = createW5DaemonMetadataBinding(options);
  const definition = CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[CREATE];
  const runKeyed = createW5KeyedOperationRunner({
    getReceiptStore: () =>
      options.getReceiptStore?.(binding.store) ?? binding.store,
  });
  // Create's ports use only the host's Git, directory and lifecycle reach.
  const lifecycleHost = createDaemonWorktreeLifecycleHost({
    ...options.lifecycle,
    getReceiptStore: (store) => options.getReceiptStore?.(store) ?? store,
    updateRow: () =>
      Promise.reject(new Error('A create decides its rows itself.')),
    // A served multi-repository root is an empty folder, never validated.
    rootFiles: () => {
      throw new Error('A create here has no root files.');
    },
  });
  const listLockPath = (workspaceId: string): string =>
    w5RecordPathFor(binding.root, { kind: 'worktrees', workspaceId });

  /**
   * One decision over the whole list, in one W5 commit under its lock, with
   * the sidebar groups reconciled as every desktop list write does; their
   * sidecar is written once the list commits.
   */
  const writeList = async <R>(
    workspaceId: string,
    apply: (rows: CreateRow[]) => { rows: CreateRow[] | null; result: R },
    beforeWrite?: () => void,
  ): Promise<R> => {
    let release: ((persist?: () => Promise<void>) => Promise<void>) | undefined;
    let afterWrite: (() => Promise<void>) | undefined;
    try {
      const result = await binding.worktreeRows.updateList(
        workspaceId,
        CREATE,
        async (listed) => {
          const rows = createRows(listed);
          const decided = apply(rows);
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
        { ...(beforeWrite && { beforeWrite }) },
      );
      await release?.(afterWrite);
      return result;
    } catch (error) {
      await release?.();
      throw error;
    }
  };

  /**
   * The reserved row as stored now; `undefined` when the list has none. Every
   * caller runs after this create's reservation wrote the list, so an absent
   * list is lost state, not a removed row: refused as an unreadable one is
   * (recovery-required), never cleaned up as a cancel (review #6, eagle).
   */
  const readRow = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<W5WorktreeLifecycleRow | undefined> => {
    // One read (osprey, heron): an absent or unreadable list, or a missing
    // row in a list with rows it couldn't read, is the list's own refusal.
    const list = await binding.worktreeList.read(workspaceId);
    if (list.authority !== 'ok') throw new WorktreeRegistryUnreadableError();
    const row = list.worktrees.find((entry) => entry.uuid === worktreeId);
    if (row === undefined && !list.complete)
      throw new WorktreeRegistryUnreadableError();
    return row;
  };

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
    // As the desktop: a malformed claim is refused, never dropped for a
    // generated id.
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
    // Without a multi-repository field, the selection is refused before the
    // project is read, as before C1b; with one, the project's kind decides.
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
    // heron N5, as the desktop's validateAbsolutePath (worktree-service.ts
    // around :3323): a relative repoPath is never recorded as a repository.
    if (!path[options.pathFlavor].isAbsolute(config.repoPath))
      throw new IdentifierValidationError(
        'Invalid repoPath: must be an absolute path',
      );
    await refuseSandbox();
    const referenceRepoPath = await options.resolveReferenceRepoPath(
      config.repoPath,
      context,
    );

    // Admission's Git reads name no worktree yet: the add's repository is
    // the project's, from its records.
    const scope = { workspaceId, worktreeId: randomUUID() };
    const { explicitBranch, existingBranch } = requestedBranchNames(
      selection.branch,
    );
    if (explicitBranch !== null) {
      // As the desktop's ensureBranchCanBeCreated: validity first, so a
      // malformed name is invalid, never reported as taken.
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
      // Path-free: the wire never names the other checkout (heron E3).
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

  /** Phase A's Git checks for `workspaceId`, as the call's caller. */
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

  /**
   * A multi-repository create's admission (CAN-10304 C1b): phase A, read-only,
   * in the desktop's order. Members come from the project's own record (M1).
   */
  const admitMultiRepo = async (
    params: CoreWorktreeCreateParams,
    context: CanopyHandlerContext,
    manifest: Record<string, unknown>,
    config: WorkspaceConfigFile,
    selectionFields: WorktreeSelectionFields,
  ): Promise<MultiRepoAdmitted> => {
    const { workspaceId } = params;
    // The recorded hosts read the project with the scope reader's checks,
    // stricter than the create's own read (a member whose name isn't a
    // string): unserved, so the desktop keeps creating it in process.
    const refuseUnreadableRecord = (error: unknown): never => {
      if (isUnreadableRecord(error))
        refuseUnserved(
          { reason: 'workspace-kind-unserved' },
          UNREADABLE_RECORD_MESSAGE,
        );
      throw error;
    };
    // Review H1: an organization's shared project (any `owner`, a malformed
    // one too) needs the desktop's use and readiness checks against the org
    // catalog (assertSharedMultiRepoWorkReady), which the daemon can't make.
    if (manifest.owner !== undefined)
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree in a shared project is unavailable here.',
      );
    // heron, after review P2: an entry the create's reader dropped (not an
    // object, or a non-string id, name or path), or a `repos` that isn't a
    // list, is one the stricter reader rejects. Refused whatever the
    // selection, so an empty one can't carry it past the key.
    const rawRepos = manifest.repos;
    if (
      rawRepos !== undefined &&
      (!Array.isArray(rawRepos) || rawRepos.length !== config.repos.length)
    )
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        UNREADABLE_RECORD_MESSAGE,
      );
    // Before the owner fence, whose scope read can't resolve such a project
    // and would fail untyped; the desktop keeps creating it in process.
    if (!servesEveryMemberId(config.repos))
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        "Couldn't create this worktree in the background service. A repository in this project has an ID it can't use.",
      );
    // The daemon serves an unsourced project; the desktop keeps creating the
    // rest in process (a source's root checkout and its repair, or an
    // archive restore).
    if (config.sourceRepoPath !== undefined)
      refuseUnserved(
        { reason: 'workspace-kind-unserved' },
        'Creating a worktree in a project with a source repository is unavailable here.',
      );
    // CAN-10707: with a tracked base, the shared root setup names the branch
    // over every checkout target, so a root-only create fails after its
    // reservation on the desktop. The daemon leaves that shape to it.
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
    // A root-only worktree on an existing branch has no repository to check
    // the branch in; the desktop keeps it.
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
        // Archive restore's repositories and bases are in-process only.
        existingBranch:
          selection.branch.kind === 'existing'
            ? selection.branch.branchName
            : null,
        // A base worktree is refused before the project is read (D24), and
        // the wire carries no per-repository map.
        baseBranch:
          selection.base.kind === 'branch' ? selection.base.baseBranch : null,
      },
      phaseAGit(workspaceId, context),
    ).catch(refuseUnreadableRecord);
    // D25, pre-key: a default name makes no Git read in phase A, and its
    // name probes run only after the claim.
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
        // Admission refused an owned project, so the owner admitted is none.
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

  /** The Labs sandbox: on, or unreadable, refuses the create (never unsandboxed). */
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

  /**
   * The record decisions both kinds' setup writes through the list writer:
   * a recovery write that fails without a W5 refusal marks the outcome
   * unknown (osprey B2).
   */
  const runnerDecisions = (
    workspaceId: string,
    state: CreateState,
    incarnation: CreatedWorktreeIncarnation,
  ): Pick<
    WorktreeCreateDecisions<DaemonCreateTypes>,
    'applyReservedWorktreeRecord' | 'applyWorktreeSetupRecord'
  > => ({
    applyReservedWorktreeRecord: (reserved, decision) => {
      const write = writeList(workspaceId, (rows) => {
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
      // osprey B2: a recovery write that fails without a W5 refusal
      // leaves the outcome unknown (the row may still read pending).
      return decision.kind === 'worktree.create.phase' &&
        decision.recoveryRequired
        ? write.catch((error: unknown) => {
            if (!isW5Refusal(error)) state.recoveryWriteFailed = error;
            throw error;
          })
        : write;
    },
    // S1: the reserved incarnation only, for both kinds; a row restored
    // under the same id is left as a missing one is.
    applyWorktreeSetupRecord: (_recordTarget, decision) =>
      writeList(workspaceId, (rows) =>
        applySetupToReservedRow(rows, incarnation, decision),
      ),
  });

  /**
   * A single-repository create's own parts (CAN-10304 C1b split them out,
   * unchanged): its one checkout, its probe, its default branch check and
   * its runner.
   */
  const singleRepoKind = (
    call: CreateCall,
    admitted: SingleRepoAdmitted,
  ): CreateKind => {
    const { workspaceId, operationId, context, requestedBranch } = call;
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
        // The single add's target is the worktree's own: no repoId.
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
                  // The paths reserved for this checkout, which the add's scope
                  // resolved from the same reserved row; recorded, not recomputed.
                  state.added.push({
                    target: addTarget,
                    repositoryPath: referenceRepoPath,
                    checkoutPath,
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
              // heron (review #5): the daemon locates the parent through the
              // row, so a row deleted first fails here, where the desktop's
              // captured path reaches shouldContinue's cancel. Cancel the same
              // way, then rethrow. A read that throws is logged and the original
              // error rethrown, so the root cause stays (recovery-required).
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
              // shortcut: no eager code graph seed, git-ready event or usage event on the daemon yet (divergence rows); add them with C1b's lifecycle.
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
              schedule: () => {
                throw new Error('A daemon create runs its setup inline.');
              },
              respond: ({ branchName }) =>
                Promise.resolve({
                  created: {
                    operationId: operationId,
                    kind: CREATE,
                    status: 'completed',
                    workspaceId,
                    worktreeId: claim.worktreeId,
                    branchName,
                    setupPhase: 'git-ready',
                  },
                }),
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
            deferred: false,
          },
        ),
    };
  };

  /**
   * A multi-repository create's own parts (CAN-10304 C1b): an empty root
   * folder (the project has no source repository) and one checkout per group
   * under it (`repos/<dirName>`); each add checked against its own repository
   * (heron B1); and
   * `runMultiRepoCreation` as its setup. The shared core keeps the keyed
   * attempt, the reservation, the recovery and the cancel.
   */
  const multiRepoKind = (
    call: CreateCall,
    admitted: MultiRepoAdmitted,
  ): CreateKind => {
    const { workspaceId, operationId, context, requestedBranch } = call;
    const { prepared } = admitted;
    const pathApi = path[options.pathFlavor];
    const join = (...parts: string[]): string => pathApi.join(...parts);
    const rootPath = (displayName: string): string =>
      options.checkoutPath(workspaceId, admitted.manifest, displayName);
    const groupOf = (
      target: WorktreeCreateTarget,
    ): IncludedCheckoutGroup<MultiRepoMember> | undefined =>
      prepared.groups.find((group) => group.dirName === target.repoId);
    // R1: the group's configured repository; the root has none.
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
      // As the desktop's reservation: the request's selection, when it names
      // one, and the resolved bases, which a recovery-required row never
      // reaches promote to record (review H2).
      rowFields: {
        ...(admitted.includedRepoIds && {
          includedRepoIds: [...admitted.includedRepoIds],
        }),
        ...(prepared.trackedRepoBaseBranches && {
          trackedRepoBaseBranches: { ...prepared.trackedRepoBaseBranches },
        }),
      },
      // As the desktop's cancel cleanup: the root folder goes with its checkouts.
      worktreeFolder: (rootCheckoutPath) => rootCheckoutPath,
      // R1: a group's checkout is registered in that group's repository.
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
      // Groups first: each lives under the root's folder.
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
        // osprey I2: C0's synchronous path runs the root setup outside its
        // setup frame, so a stop or a deleted row isn't seen there. Check
        // before it, and cancel a root setup that throws once the row is
        // gone. The desktop's wire create keeps the gap.
        const cancelIfGone = async (): Promise<boolean> => {
          // Review G2: a cancel that recorded recovery already decided; a
          // second cleanup would remove the row its answer names.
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
        // The paths reserved for an add's checkout; recorded, not recomputed.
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
                // The suggested facts are never read (refused at admission).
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
              dirs: ports.dirs,
              rootFiles: ports.rootFiles,
              lifecycle: {
                shouldContinue,
                cancelled,
                // shortcut: no eager code graph seed, git-ready event or usage event on the daemon yet (divergence rows), as single-repo.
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
                schedule: () => {
                  throw new Error('A daemon create runs its setup inline.');
                },
                // An empty root never needs repair.
                respond: ({ branchName }) =>
                  Promise.resolve({
                    created: {
                      operationId,
                      kind: CREATE,
                      status: 'completed',
                      workspaceId,
                      worktreeId: claim.worktreeId,
                      branchName,
                      setupPhase: 'git-ready',
                    },
                  }),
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
              // A base worktree is refused at admission (D24).
              baseWorktreeName: null,
              projectName: admitted.projectName,
              members: multiRepoMemberCheckouts(
                prepared,
                workspaceId,
                claim.worktreeId,
              ),
              root: { target },
              trackedBase: prepared.trackedRepoBaseBranches !== undefined,
              // As the desktop's wire create: no repairWorkspaceRoot, and
              // restoreClaudeMd defaulting to true (an empty root has no files).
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
          // A lost list makes the check throw in place of the root's own
          // failure (still recovery-required): keep that failure in the log.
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

  /** After admission: the reservation, the checkout and the answer. */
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

    // A call already answered starts nothing (repair's rule).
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
      // C0 removed the empty claim and proved nothing remains: the key is
      // free again, as the runner's own flag says.
      confirmEffectsAbsent: (error) => {
        effectsStarted = false;
        return attempt.confirmEffectsAbsent(error);
      },
    };

    const call: CreateCall = {
      workspaceId,
      operationId,
      context,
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
                  // As the desktop's wire create (worktree-service.ts): branch
                  // names are reserved only for `defaultBranchNaming:
                  // 'worktree-id'`, which the wire never sets; a default branch
                  // is `<name>-<timestamp>`, checked by `isCandidateUsable`.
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
          // A new row has no local replica; the list writer stores none.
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
        // Each reserved checkout in its own repository (a group's, for C1b).
        isRegisteredCheckoutPath: (repositoryPath, checkoutPath) =>
          options.git.checkoutRegistered(
            {
              ...scope(randomUUID()),
              ...kind.repositoryScope(repositoryPath),
            },
            checkoutPath,
            context,
          ),
        // Read again at the reservation, as the desktop does on each attempt.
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
              // Keyed: a collision writes nothing, so a later candidate's
              // no-effect failure may still free the key.
              return {
                rows: next.status === 'collision' ? null : next.worktrees,
                result: { status: next.status },
              };
            },
            beforeWrite,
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
      // As the desktop's failure accounting (worktree-service.ts `if
      // (!effectsStarted) throw attempt.validationError(...)`): any failure
      // before the metadata claim, an unreadable list included, frees the key.
      if (!effectsStarted)
        throw attempt.validationError(
          error instanceof Error ? error : new Error(String(error)),
        );
      // A removed claim took the branch above, its key freed. Here the key
      // is kept, so a failure (an interrupted probe, an unserved refusal, a
      // stale list or a reserved branch or checkout whose claim C0 couldn't
      // remove, or a record the recorded hosts turned to reject: heron)
      // answers recovery, as the key's replays do (osprey's S2
      // trace; review #5). The store's refusals about the key itself
      // (reused, expired, in progress, recovery required, abandoned, or a
      // bug) keep the store's answer for the key: C0's isW5CommitRefusal
      // excludes them, so it skips the claim cleanup for them (osprey).
      throw error instanceof W5CommitRefusedError && !isW5CommitRefusal(error)
        ? error
        : recoveryRequired(error);
    }
    const { claim, worktree } = reservation;
    const target = scope(claim.worktreeId);
    // The reserved incarnation, as the record applies name it.
    const ref = { uuid: claim.worktreeId, createdAt: worktree.createdAt };
    const checkoutPath = kind.rootCheckoutPath(worktree, claim.displayName);

    // heron B1: every add runs only in the repository admission resolved.
    const ports = lifecycleHost.forCall(context, kind.expectedRepository);
    const state: CreateState = { added: [] };

    /**
     * Records the reserved row recovery-required, so repair finds it. A W5
     * refusal leaves the answer `recoveryRequired`; any other failure means
     * the row may still read pending, so the outcome is unknown (osprey B2).
     */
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

    /** Whether setup still owns the reservation: no stop, and its row stands. */
    const shouldContinue = async (): Promise<boolean> => {
      if (stopKind(context) !== undefined) return false;
      // heron M1: an unreadable list throws (as the desktop's
      // ReservedWorktreeStorageError); only an absent row means deleted.
      const row = await readRow(workspaceId, claim.worktreeId);
      return row !== undefined && row.createdAt === worktree.createdAt;
    };

    const removeMetadata = (): Promise<void> =>
      // heron W2: the directory the claim made, never a recomputed one. A
      // leftover is inert: isStorageClean is false, so it's never adopted.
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
      const stopped = stopKind(context);
      const quiet = detached(context);
      // heron N2: an unreadable list throws, as the desktop's
      // isSupersededByReusedWorktreeId does; nothing is cleaned blind.
      const current = await readRow(workspaceId, claim.worktreeId);
      // heron E4: a reused id's newer row is not this create's to clean.
      if (current !== undefined && current.createdAt !== worktree.createdAt) {
        state.cancelled = stopped ?? 'cancelled';
        return;
      }
      if (state.addFailed) {
        // heron W3: while the row stands, a failed add is repair's to clean.
        if (current !== undefined) return recordRecovery(state.addFailed);
        // osprey I1: the row was deleted mid-add. Remove this call's own
        // reserved checkout paths, best effort, and its metadata.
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
      // osprey B1 (D19, stricter than the desktop): stop at the first
      // failure that would strand state, and leave the row for repair.
      // Last added first: a group's checkout lives under its root's folder.
      for (const added of [...state.added].reverse()) {
        try {
          await options.lifecycle.removeAddedCheckout(added, quiet);
        } catch (error) {
          return recordRecovery(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
      const folder = kind.worktreeFolder(checkoutPath);
      if (folder !== undefined)
        try {
          await rm(folder, { recursive: true, force: true });
        } catch (error) {
          return recordRecovery(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      // Only a branch this create's add made, and only for a cancel or a
      // deadline while its row stands: an archive that removed the row
      // decided the branch, even if a deadline passed too (review #5b). When
      // the archive preference reads on, `branch -D` only while the branch
      // still points at the commit the add made it at (`forceAtTip`,
      // CAN-10710): a branch moved or replaced since is no longer the
      // create's and is kept, and Git's own refusal keeps one any worktree
      // uses. Unlike `branch -d`, no merged check: a branch still at its
      // start commit holds no work.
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
        // D10: a refused delete (a branch moved since the add, or one Git
        // finds in use) is kept and logged.
        if (preference === 'on')
          for (const created of createdBranches) {
            // Review G1: as the desktop deletes in the repository it
            // captured, a target now naming another repository keeps its
            // branch. Limit: a reassignment inside the worker's own resolve
            // (CAN-10393).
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
      if (state.recoveryWriteFailed !== undefined)
        throw recoveryOutcomeUnknown(state.recoveryWriteFailed);
      if (state.recovery) throw recoveryRequired(state.recovery);
      // A refusal (a branch Git renamed) keeps its own answer; the key needs recovery.
      if (error instanceof WorktreeCreationRefusedError) throw error;
      if (state.cancelled === undefined) throw recoveryRequired(error);
    }
    const outcome: CreateOutcome = response ?? {
      cancelled: state.cancelled ?? 'cancelled',
    };
    return receiptCommit(
      {
        ...commitOptions,
        locks: [{ kind: 'list', path: listLockPath(workspaceId) }],
      },
      outcome,
    );
  };

  /** The worktree list as stored, or a refusal when it can't prove absence. */
  const readList = async (workspaceId: string): Promise<CreateRow[]> => {
    const read = await binding.worktreeList.read(workspaceId);
    if (read.authority === 'absent') return [];
    if (read.authority !== 'ok' || !read.complete)
      throw new WorktreeRegistryUnreadableError();
    return createRows(read.worktrees);
  };

  /**
   * The receipt rides a last commit. A failure after its work, other than a
   * W5 refusal, may have landed it: the outcome is unknown.
   */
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
    // The create's errors carry no core.workspace.* code, which the metadata
    // mapper would emit and the schema strip: the project address answers in
    // the worktree's own terms.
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
                parameters: {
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
                },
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
            // osprey: a Git read interrupted with the key free (admission's
            // origin fetch, or a reservation probe whose claim C0 removed) is
            // typed, never internal.
            if (error instanceof GitBranchWriteInterrupted)
              throw interruptedBeforeEffects(error, context);
            // A backstop for D25's refusal at admission: a record that turns
            // unreadable later answers typed, never internal. Only with the
            // key free: the reservation answers a kept key's as recovery.
            if (isUnreadableRecord(error))
              throw unserved(
                { reason: 'workspace-kind-unserved' },
                UNREADABLE_RECORD_MESSAGE,
              );
            // A CanopyOperationError (an unknown completion, a cancel) passes as is.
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
