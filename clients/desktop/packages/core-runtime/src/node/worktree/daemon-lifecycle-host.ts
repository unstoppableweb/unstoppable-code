import { dirname } from 'node:path';
import { WORKER_GIT_GRANTS } from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { W5ReceiptStore } from '../w5/keyed-operation';
import type {
  WorktreeRecordTarget,
  WorktreeRecoveryDecision,
} from '../w5/lifecycle-ports';
import type {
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
  readonly branchFacts: Pick<WorktreeCreateBranchFacts, 'existsAfterFetch'>;
  readonly dirs: WorktreeCreateCheckoutDirs;
  readonly rootFiles: WorktreeCreateRootFiles<DaemonWorktreeRootIssue>;
  readonly decisions: DaemonWorktreeRowDecisions;
  /** A target's checkout, as the daemon's scope resolver places it. */
  locate(target: WorktreeCreateTarget): Promise<DaemonWorktreeCheckoutLocation>;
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
   * Git chain and released before the add (CAN-10303).
   */
  addBranchFacts(
    target: WorktreeCreateTarget,
    branch: string,
    context: CanopyHandlerContext,
  ): Promise<{ local: boolean; remote: boolean }>;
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
}

export interface DaemonWorktreeLifecycleHost {
  /** The ports for one wire call of `context`'s caller. */
  forCall(context: CanopyHandlerContext): DaemonWorktreeLifecyclePorts;
}

/** `worker.git.worktree.add`'s params; a mode is revision 2, as the desktop sends. */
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
  if (mode === undefined) return { scope, branch };
  if (mode.kind === 'startPoint')
    return {
      scope,
      branch,
      revision: 2,
      startPoint: mode.startPoint,
      ...(mode.trackingRef !== undefined && { trackingRef: mode.trackingRef }),
    };
  return {
    scope,
    branch,
    revision: 2,
    existingBranch:
      mode.namespace === undefined ? {} : { namespace: mode.namespace },
  };
}

/** The branch an add answers, or a refusal of an answer without one. */
function addedBranch(result: unknown): string {
  const branch: unknown =
    typeof result === 'object' && result !== null
      ? Reflect.get(result, 'branch')
      : undefined;
  if (typeof branch !== 'string')
    throw new Error('worker.git.worktree.add answered without a branch');
  return branch;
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
    forCall: (context) => {
      const locate = (
        target: WorktreeCreateTarget,
      ): Promise<DaemonWorktreeCheckoutLocation> =>
        options.locate(target, context);
      return {
        git: {
          add: async (target, branch, mode) =>
            addedBranch(
              await options.workerInstruction(
                'worker.git.worktree.add',
                worktreeAddParams(target, branch, mode),
                context,
                WORKER_GIT_GRANTS.worktreeWrite,
              ),
            ),
        },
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
      };
    },
  };
}
