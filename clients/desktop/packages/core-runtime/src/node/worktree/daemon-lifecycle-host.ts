import { dirname } from 'node:path';
import {
  WORKER_GIT_GRANTS,
  WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { W5ReceiptStore } from '../w5/keyed-operation';
import type {
  WorktreeRecordTarget,
  WorktreeRecoveryDecision,
} from '../w5/lifecycle-ports';
import type {
  BranchFactsAfterFetch,
  WorktreeCreateAddMode,
  WorktreeCreateBranchFacts,
  WorktreeCreateCheckoutDirs,
  WorktreeCreateGitPort,
  WorktreeCreateRootFiles,
  WorktreeCreateTarget,
} from './create-orchestration';
import {
  repairWorkspaceRoot,
  validateWorkspaceRoot,
  type WorkspaceRootRepairPorts,
} from '../workspace/root-files';
import {
  completeSourceRootRepair,
  recordCheckoutRepository,
} from './repair-decisions';

/*
 * The daemon's worktree lifecycle host (CAN-10303 PR-1b): create
 * orchestration's ports, bound on the daemon for one wire call, so
 * `repairWorktree` (`./repair`) and the create runners
 * (`./create-orchestration`) run there over the same members. Every member
 * is the create port type itself; this module adds no second shape.
 *
 * PR-1b binds what repair uses: Git's add in all three modes, the branch
 * facts after a fetch, the checkout directories, the project root's files
 * and repair's two row decisions. Create (CAN-10304) adds its members here,
 * append-only: the remaining branch facts and the reservation decisions.
 *
 * The binding is per call because each worker call runs under that caller's
 * own grants, filtered to the one the operation needs and never widened, as
 * the daemon's branch rename does. It writes `worktree_list` only through
 * the daemon's W5 authority (`updateRow`), and the root files only through
 * a filesystem port the daemon supplies (added with their body); it adds no
 * writer.
 */

/** A root-file finding, as the desktop's repair dialog lists it. */
export interface DaemonWorktreeRootIssue {
  readonly code: string;
  readonly message: string;
  readonly blocking: boolean;
}

/** A row as the decisions read it: its incarnation and creation record. */
export interface DaemonWorktreeRow {
  readonly uuid: string;
  readonly createdAt: string;
  readonly branchName: string;
  readonly setupPhase?: string;
  readonly creation?: {
    readonly state?: string;
    readonly phase?: string;
    readonly operationId?: string;
    readonly checkouts?: unknown;
  };
}

/** The outcome of one row decision, as the desktop's record port answers. */
export type DaemonWorktreeRowOutcome =
  | {
      readonly status: 'recorded' | 'unchanged';
      readonly worktree: DaemonWorktreeRow;
    }
  | { readonly status: 'not-found'; readonly worktree: null };

/** Repair's row decisions on the daemon's W5 authority. */
export interface DaemonWorktreeRowDecisions {
  applyRecoveryDecision(
    target: WorktreeRecordTarget,
    decision: Extract<
      WorktreeRecoveryDecision,
      {
        kind:
          | 'recovery.complete-source-root-repair'
          | 'recovery.record-checkout-repository';
      }
    >,
  ): Promise<DaemonWorktreeRowOutcome>;
}

/** Where a checkout lies and the configured repository it is made from. */
export interface DaemonWorktreeCheckoutLocation {
  /** A host path. */
  readonly path: string;
  /** A host path; absent for a source-less project's root. */
  readonly repositoryPath?: string;
}

/** The ports for one wire call. */
export interface DaemonWorktreeLifecyclePorts {
  readonly git: WorktreeCreateGitPort;
  /**
   * The targets whose branch this call's adds created (CAN-10304): a
   * target's `repoId`, or `WORKSPACE_ROOT_REPO_ID` for the root. Only an add
   * the worker answered `created: true` counts (CAN-10536): an add of no mode
   * checks out a local branch of that name if one exists, an `existingBranch`
   * add usually reuses one, and a failed add made none. A cancelled create
   * deletes branches from this map only. CAN-10710: each target maps to the
   * commit its add made the branch at (revision 5's `commit`); an add answered
   * made without a valid commit is not recorded, so its branch is kept. The
   * cancel deletes a branch only while it still points at that commit.
   */
  readonly createdTargets: ReadonlyMap<string, string>;
  readonly branchFacts: Pick<WorktreeCreateBranchFacts, 'existsAfterFetch'>;
  readonly dirs: WorktreeCreateCheckoutDirs;
  readonly rootFiles: WorktreeCreateRootFiles<DaemonWorktreeRootIssue>;
  readonly decisions: DaemonWorktreeRowDecisions;
  /** A target's checkout, as the daemon's scope resolver places it. */
  locate(target: WorktreeCreateTarget): Promise<DaemonWorktreeCheckoutLocation>;
  /**
   * Whether `target` still resolves to the repository at
   * `expectedRepositoryPath`, as an add checks (heron B1). False without the
   * host's port.
   */
  isRepository(
    target: WorktreeCreateTarget,
    expectedRepositoryPath: string,
  ): Promise<boolean>;
}

/** The daemon composition's reach, given once at startup. */
export interface DaemonWorktreeLifecycleHostOptions {
  /** The daemon's canonical data root. */
  readonly dataRoot: string;
  /**
   * The W5 receipt store keyed attempts run over (repair here, create in
   * CAN-10304), as the daemon metadata binding's `getReceiptStore`.
   */
  readonly getReceiptStore: (store: W5ReceiptStore) => W5ReceiptStore;
  /**
   * Dispatches a worker instruction in process under `context`'s caller,
   * with its grants filtered to `grant` (never widened).
   */
  workerInstruction(
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
    grant: string,
  ): Promise<unknown>;
  /** The same for a worker query. */
  workerQuery(
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
    grant: string,
  ): Promise<unknown>;
  /**
   * Applies `apply` to the row under the worktree list's W5 lock and writes
   * the result through the daemon's W5 authority; `null` from `apply` means
   * another incarnation, and nothing is written.
   */
  updateRow(
    target: WorktreeRecordTarget,
    apply: (row: DaemonWorktreeRow) => DaemonWorktreeRow | null,
  ): Promise<{ found: boolean; row: DaemonWorktreeRow | null }>;
  /**
   * Whether `branch` is local or on `origin` in the repository the add for
   * `target` runs in, after the add's fetch, admitted on that repository's
   * Git chain and released before the add (CAN-10303), and whether its
   * fetch refreshed origin (CAN-10906).
   */
  addBranchFacts(
    target: WorktreeCreateTarget,
    branch: string,
    context: CanopyHandlerContext,
  ): Promise<BranchFactsAfterFetch>;
  /** A target's checkout, from the daemon's records only. */
  locate(
    target: WorktreeCreateTarget,
    context: CanopyHandlerContext,
  ): Promise<DaemonWorktreeCheckoutLocation>;
  /** The root-file reads and writes of `target`'s workspace. */
  rootFiles(
    target: WorktreeCreateTarget,
    context: CanopyHandlerContext,
  ): WorkspaceRootRepairPorts<unknown>;
  /** Makes a directory and its missing parents. */
  makeDirectory(path: string): Promise<void>;
  /**
   * Whether the repository `target`'s add runs in is the one at
   * `expectedRepositoryPath` (CAN-10304, heron B1): the same Git repository,
   * by its resolved common directory. Only a call with an expected
   * repository asks; without this port such a call refuses every add.
   */
  isAddRepository?(
    target: WorktreeCreateTarget,
    expectedRepositoryPath: string,
    context: CanopyHandlerContext,
  ): Promise<boolean>;
}

export interface DaemonWorktreeLifecycleHost {
  /**
   * The ports for one wire call of `context`'s caller. With
   * `expectedRepository` (the repository a create's admission resolved, or
   * per target for a multi-repository create), every add first checks its
   * repository is that one; a target with none, or a mismatch, refuses
   * before Git runs, but after the create's reservation, so the create
   * answers `core.worktree.recoveryRequired`. Repair passes none.
   */
  forCall(
    context: CanopyHandlerContext,
    expectedRepository?:
      | string
      | ((target: WorktreeCreateTarget) => string | undefined),
  ): DaemonWorktreeLifecyclePorts;
}

/** An add whose repository is not the one admission resolved. */
function repositoryChangedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      "The project's repository changed after the worktree create was admitted. Try again.",
    retry: { kind: 'never' },
  });
}

/**
 * `worker.git.worktree.add`'s params at revision 4 (CAN-10536), which this
 * process's own worker serves: its answer says whether the add made the
 * branch. A mode is as the desktop sends it.
 */
function worktreeAddParams(
  target: WorktreeCreateTarget,
  branch: string,
  mode: WorktreeCreateAddMode | undefined,
): Record<string, unknown> {
  const scope = {
    workspaceId: target.workspaceId,
    worktreeId: target.worktreeId,
    ...(target.repoId !== undefined && { repoId: target.repoId }),
  };
  const revision = WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION;
  if (mode === undefined) return { scope, branch, revision };
  if (mode.kind === 'startPoint')
    return {
      scope,
      branch,
      revision,
      startPoint: mode.startPoint,
      ...(mode.trackingRef !== undefined && { trackingRef: mode.trackingRef }),
    };
  return {
    scope,
    branch,
    revision,
    existingBranch:
      mode.namespace === undefined ? {} : { namespace: mode.namespace },
  };
}

/**
 * The branch an add answers and whether it made it, or a refusal of an
 * answer without a branch. Fail-safe (CAN-10536): only an explicit
 * `created: true` counts as made. An answer without `created` (a worker that
 * answered an earlier revision) or with any other value made nothing this
 * call knows of, so a cancel keeps the branch. CAN-10710: the same for a made
 * branch without a full object id as its `commit`: the cancel could not
 * check that the branch is still the add's, so it keeps it.
 */
function addedBranch(result: unknown): {
  branch: string;
  commit: string | undefined;
} {
  const branch: unknown =
    typeof result === 'object' && result !== null
      ? Reflect.get(result, 'branch')
      : undefined;
  if (typeof branch !== 'string')
    throw new Error('worker.git.worktree.add answered without a branch');
  const created: unknown = Reflect.get(Object(result), 'created');
  const commit: unknown = Reflect.get(Object(result), 'commit');
  return {
    branch,
    commit:
      created === true &&
      typeof commit === 'string' &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)
        ? commit
        : undefined,
  };
}

type RepairDecision = Parameters<
  DaemonWorktreeRowDecisions['applyRecoveryDecision']
>[1];

/** The row a repair decision leaves, or `null` for another incarnation. */
function decidedRow(
  current: DaemonWorktreeRow,
  decision: RepairDecision,
): DaemonWorktreeRow | null {
  if (current.createdAt !== decision.createdAt) return null;
  if (decision.kind === 'recovery.complete-source-root-repair')
    return completeSourceRootRepair(current, decision.operationId);
  return recordCheckoutRepository(
    current,
    decision.checkoutPath,
    decision.repositoryPath,
  );
}

export function createDaemonWorktreeLifecycleHost(
  options: DaemonWorktreeLifecycleHostOptions,
): DaemonWorktreeLifecycleHost {
  return {
    forCall: (context, expectedRepository) => {
      const locate = (
        target: WorktreeCreateTarget,
      ): Promise<DaemonWorktreeCheckoutLocation> =>
        options.locate(target, context);
      const createdTargets = new Map<string, string>();
      return {
        git: {
          add: async (target, branch, mode) => {
            // heron B1: the add runs only in the repository admission read.
            if (expectedRepository !== undefined) {
              const expectedRepositoryPath =
                typeof expectedRepository === 'string'
                  ? expectedRepository
                  : expectedRepository(target);
              if (
                expectedRepositoryPath === undefined ||
                !(await options.isAddRepository?.(
                  target,
                  expectedRepositoryPath,
                  context,
                ))
              )
                throw repositoryChangedError();
            }
            const added = addedBranch(
              await options.workerInstruction(
                'worker.git.worktree.add',
                worktreeAddParams(target, branch, mode),
                context,
                WORKER_GIT_GRANTS.worktreeWrite,
              ),
            );
            if (added.commit !== undefined)
              createdTargets.set(
                target.repoId ?? WORKSPACE_ROOT_REPO_ID,
                added.commit,
              );
            return added.branch;
          },
        },
        createdTargets,
        branchFacts: {
          existsAfterFetch: (target, branch) =>
            options.addBranchFacts(target, branch, context),
        },
        dirs: {
          prepareParent: async (target) =>
            options.makeDirectory(dirname((await locate(target)).path)),
          createEmptyRoot: async (target) =>
            options.makeDirectory((await locate(target)).path),
        },
        rootFiles: {
          validate: async (target) =>
            validateWorkspaceRoot(
              options.rootFiles(target, context),
              (await locate(target)).path,
            ),
          repair: async (target, restoreClaudeMd) =>
            repairWorkspaceRoot(
              options.rootFiles(target, context),
              (await locate(target)).path,
              restoreClaudeMd,
            ),
        },
        decisions: {
          applyRecoveryDecision: async (target, decision) => {
            // As the desktop's record port: the last pass decides, and no
            // pass or another incarnation is `not-found`.
            const pass = { changed: false };
            const { row } = await options.updateRow(target, (current) => {
              const next = decidedRow(current, decision);
              pass.changed = next !== null && next !== current;
              return next;
            });
            if (row === null) return { status: 'not-found', worktree: null };
            return {
              status: pass.changed ? 'recorded' : 'unchanged',
              worktree: row,
            };
          },
        },
        locate,
        isRepository: async (target, expectedRepositoryPath) =>
          (await options.isAddRepository?.(
            target,
            expectedRepositoryPath,
            context,
          )) === true,
      };
    },
  };
}
