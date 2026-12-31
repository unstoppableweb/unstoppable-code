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

export interface DaemonWorktreeRootIssue {
  readonly code: string;
  readonly message: string;
  readonly blocking: boolean;
}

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

export type DaemonWorktreeRowOutcome =
  | {
      readonly status: 'recorded' | 'unchanged';
      readonly worktree: DaemonWorktreeRow;
    }
  | { readonly status: 'not-found'; readonly worktree: null };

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

export interface DaemonWorktreeCheckoutLocation {
  readonly path: string;
  readonly repositoryPath?: string;
}

export interface DaemonWorktreeLifecyclePorts {
  readonly git: WorktreeCreateGitPort;
  readonly createdTargets: ReadonlyMap<string, string>;
  readonly branchFacts: Pick<WorktreeCreateBranchFacts, 'existsAfterFetch'>;
  readonly dirs: WorktreeCreateCheckoutDirs;
  readonly rootFiles: WorktreeCreateRootFiles<DaemonWorktreeRootIssue>;
  readonly decisions: DaemonWorktreeRowDecisions;
  locate(target: WorktreeCreateTarget): Promise<DaemonWorktreeCheckoutLocation>;
  isRepository(
    target: WorktreeCreateTarget,
    expectedRepositoryPath: string,
  ): Promise<boolean>;
}

export interface DaemonWorktreeLifecycleHostOptions {
  readonly dataRoot: string;
  readonly getReceiptStore: (store: W5ReceiptStore) => W5ReceiptStore;
  workerInstruction(
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
    grant: string,
  ): Promise<unknown>;
  workerQuery(
    operation: string,
    params: unknown,
    context: CanopyHandlerContext,
    grant: string,
  ): Promise<unknown>;
  updateRow(
    target: WorktreeRecordTarget,
    apply: (row: DaemonWorktreeRow) => DaemonWorktreeRow | null,
  ): Promise<{ found: boolean; row: DaemonWorktreeRow | null }>;
  addBranchFacts(
    target: WorktreeCreateTarget,
    branch: string,
    context: CanopyHandlerContext,
  ): Promise<BranchFactsAfterFetch>;
  locate(
    target: WorktreeCreateTarget,
    context: CanopyHandlerContext,
  ): Promise<DaemonWorktreeCheckoutLocation>;
  rootFiles(
    target: WorktreeCreateTarget,
    context: CanopyHandlerContext,
  ): WorkspaceRootRepairPorts<unknown>;
  makeDirectory(path: string): Promise<void>;
  isAddRepository?(
    target: WorktreeCreateTarget,
    expectedRepositoryPath: string,
    context: CanopyHandlerContext,
  ): Promise<boolean>;
}

export interface DaemonWorktreeLifecycleHost {
  forCall(
    context: CanopyHandlerContext,
    expectedRepository?:
      | string
      | ((target: WorktreeCreateTarget) => string | undefined),
  ): DaemonWorktreeLifecyclePorts;
}

function repositoryChangedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      "The project's repository changed after the worktree create was admitted. Try again.",
    retry: { kind: 'never' },
  });
}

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
