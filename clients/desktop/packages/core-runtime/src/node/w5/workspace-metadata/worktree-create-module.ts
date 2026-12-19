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
import {
  isWorktreeCreationPreEffectRefusal,
  reserveWorktreeCreation,
  runSingleRepoCreation,
  WorktreeCreationRefusedError,
  type WorktreeCreateBase,
  type WorktreeCreateTarget,
  type WorktreeCreateTypes,
  type WorktreeReservation,
} from '../../worktree/create-orchestration';
import {
  applyReservedWorktreeRecordTo,
  applySetupToReservedRow,
  applyWorktreeCreationReservationTo,
  removesReservedWorktree,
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
} from '../../worktree/daemon-lifecycle-host';
import {
  claimWorktreeMetadataDirectory,
  type WorktreeMetadataIdentity,
} from '../../worktree/worktree-metadata-reservation';
import {
  requestedBranchNames,
  resolveWorktreeCreationSelection,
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
    healthIssue?: unknown;
  };

interface DaemonCreateTypes extends WorktreeCreateTypes {
  readonly worktree: CreateRow;
  readonly healthIssue: Record<string, unknown>;
}

/** A cancel's answer, saved for the key. */
type CancelKind = 'cancelled' | 'deadline_exceeded';

/** What a keyed attempt saves: the created worktree or its cancel. */
type CreateOutcome =
  | { readonly created: CoreWorktreeCreateResult }
  | { readonly cancelled: CancelKind };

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
function refuseUnserved(
  details: CoreWorktreeCreateUnservedDetails,
  message: string,
): never {
  const error = unserved(details, message);
  unservedErrors.add(error);
  throw error;
}

/** The request fields C1a refuses before any effect (C1a.2 and later). */
const UNSERVED_FIELDS = [
  'suggestedBranch',
  'sidebarItemGroupId',
  'includedRepositoryIds',
  'baseHeadSha',
  'targetId',
  'firstChat',
  'firstMessage',
] as const;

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
    rootFiles: () => {
      throw new Error('A single-repository create has no root files.');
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
    if ((await binding.worktreeList.read(workspaceId)).authority === 'absent')
      throw new W5CommitRefusedError(
        'recovery-required',
        `Worktree list for ${workspaceId} is missing.`,
      );
    return binding.worktreeRows.read(workspaceId, worktreeId);
  };

  /** Admission: everything refused before the key is used. */
  interface Admitted {
    /** The `workspace.json` document admission read. */
    readonly manifest: Record<string, unknown>;
    readonly referenceRepoPath: string;
    readonly explicitBranch: string | null;
    readonly existingBranch: string | null;
    readonly base: WorktreeCreateBase | null;
  }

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
    const selection = resolveWorktreeCreationSelection(
      {
        ...(params.branch !== undefined && { branchName: params.branch }),
        ...(params.existingBranch !== undefined && {
          existingBranch: params.existingBranch,
        }),
        ...(params.baseBranch !== undefined && {
          baseBranch: params.baseBranch,
        }),
      },
      'single-repo',
    );

    await admitW5Workspace(binding, workspaceId);
    const manifestRead = await binding.readManifest(workspaceId);
    const detail = options.normalizeWorkspaceConfig(manifestRead);
    if (detail.authority === 'unreadable')
      throw new WorktreeCreationRefusedError(
        'configuration-unavailable',
        "Couldn't create this worktree because this project's settings couldn't be read.",
      );
    const { config } = detail;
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
      manifest: manifestRead.document,
      referenceRepoPath,
      explicitBranch,
      existingBranch,
      base,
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

  /** After admission: the reservation, the checkout and the answer. */
  const create = async (
    params: CoreWorktreeCreateParams,
    admitted: Admitted,
    context: CanopyHandlerContext,
    commitOptions: W5CommitOptions,
    attempt: W5KeyedAttempt,
  ): Promise<CreateOutcome> => {
    const { workspaceId } = params;
    const { referenceRepoPath, explicitBranch, existingBranch, base } =
      admitted;
    const requestedBranch = existingBranch ?? explicitBranch;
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
                  repositoryPaths: [referenceRepoPath],
                  // As the desktop's wire create (worktree-service.ts): branch
                  // names are reserved only for `defaultBranchNaming:
                  // 'worktree-id'`, which the wire never sets; a default branch
                  // is `<name>-<timestamp>`, checked by `isCandidateUsable`.
                  reserveBranchNames: false,
                }
              : undefined,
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
            checkouts: [
              {
                repositoryPath: referenceRepoPath,
                checkoutPath: options.checkoutPath(
                  workspaceId,
                  admitted.manifest,
                  displayName,
                ),
              },
            ],
          },
          ...(base && { trackedBaseBranch: base.trackedBranch }),
        }),
        withCapturedKeys: (_worktreeId, _displayName, body) => body(),
        ...(requestedBranch === null && {
          isCandidateUsable: (displayName: string): Promise<boolean> =>
            options.git.isBranchNameAvailable(
              scope(randomUUID()),
              defaultBranch(displayName),
              context,
            ),
        }),
        isRegisteredCheckoutPath: (_repositoryPath, checkoutPath) =>
          options.git.checkoutRegistered(
            scope(randomUUID()),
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
      // remove) answers recovery, as the key's replays do (osprey's S2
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
    const checkoutPath =
      worktree.creation?.checkouts[0]?.checkoutPath ??
      options.checkoutPath(workspaceId, admitted.manifest, claim.displayName);

    // heron B1: every add runs only in the repository admission resolved.
    const ports = lifecycleHost.forCall(context, referenceRepoPath);
    const state: {
      added: WorktreeCreateAddedCheckout[];
      addFailed?: Error;
      cancelled?: CancelKind;
      /** Answer `core.worktree.recoveryRequired` with this cause. */
      recovery?: Error;
      /** A recovery write that failed without a W5 refusal: the outcome is unknown. */
      recoveryWriteFailed?: unknown;
    } = { added: [] };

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
        // reserved checkout path, best effort, and its metadata.
        await options.lifecycle
          .removeAddedCheckout(
            {
              target,
              repositoryPath: referenceRepoPath,
              checkoutPath,
            },
            quiet,
          )
          .catch((error: unknown) =>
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
      for (const added of state.added) {
        try {
          await options.lifecycle.removeAddedCheckout(added, quiet);
        } catch (error) {
          return recordRecovery(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
      // Only a branch this create's add made, and only for a cancel or a
      // deadline while its row stands: an archive that removed the row
      // decided the branch, even if a deadline passed too (review #5b). A
      // safe delete when the archive preference reads on (D13: no tip check).
      if (
        current !== undefined &&
        stopped !== undefined &&
        createdBranchName !== null &&
        ports.createdTargets.size > 0
      ) {
        const preference = await options
          .deleteBranchOnArchive()
          .catch((): WorktreeCreateBranchDeletePreference => 'unknown');
        if (preference === 'on')
          await options.lifecycle
            .workerInstruction(
              'worker.git.branch.delete',
              {
                scope: { workspaceId },
                branch: createdBranchName,
                deletion: { kind: 'merged' },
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

    let response: CoreWorktreeCreateResult | undefined;
    try {
      response = await runSingleRepoCreation<
        DaemonCreateTypes,
        CoreWorktreeCreateResult
      >(
        {
          decisions: {
            applyReservedWorktreeRecord: (reserved, decision) => {
              const write = writeList(workspaceId, (rows) => {
                const next = applyReservedWorktreeRecordTo(
                  rows,
                  { uuid: reserved.worktreeId, createdAt: reserved.createdAt },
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
            applyWorktreeSetupRecord: (recordTarget, decision) =>
              writeList(workspaceId, (rows) =>
                applySetupToReservedRow(
                  rows,
                  { uuid: recordTarget.worktreeId, createdAt: ref.createdAt },
                  decision,
                ),
              ),
          },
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
                const row = await readRow(workspaceId, claim.worktreeId).catch(
                  (readError: unknown) => {
                    options.warn?.('worktree_create_parent_reread_failed', {
                      error: errorMessage(readError),
                    });
                    throw error;
                  },
                );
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
                operationId: operationId,
                kind: CREATE,
                status: 'completed',
                workspaceId,
                worktreeId: claim.worktreeId,
                branchName,
                setupPhase: 'git-ready',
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
      );
    } catch (error) {
      if (state.recoveryWriteFailed !== undefined)
        throw recoveryOutcomeUnknown(state.recoveryWriteFailed);
      if (state.recovery) throw recoveryRequired(state.recovery);
      // A refusal (a branch Git renamed) keeps its own answer; the key needs recovery.
      if (error instanceof WorktreeCreationRefusedError) throw error;
      if (state.cancelled === undefined) throw recoveryRequired(error);
    }
    const outcome: CreateOutcome =
      response !== undefined
        ? { created: response }
        : { cancelled: state.cancelled ?? 'cancelled' };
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
