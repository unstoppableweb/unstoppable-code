import {
  decodeW5WorktreeBranchRenameOutcome,
  type W5WorktreeBranchRenameOutcome,
} from '@canopy/core-runtime/node/w5/worktree-outcome';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  checkW5ExpectedRevision,
  runW5BoundaryOperation,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import {
  withW5Commit,
  W5RevisionConflictError,
} from './w5-commit-log-file-store';
import {
  WORKSPACE_ROOT_REPO_ID,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { checkBranchNameForRename } from './git';
import {
  isInsideAnotherCheckout,
  MEMBER_CHECKOUT_UNAVAILABLE_MESSAGE,
} from './member-checkout-identity';
import { w5RecordReadPaths } from './paths';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import {
  resolveWorkspaceMemberCheckoutDir,
  resolveWorktreeCwd,
} from './resolve-worktree';
import { validateId } from './validation';
import { WORKTREE_LIST_STORAGE, withStorageAdmission } from './w5-storage';
import { applyWorktreeBranchRenameDecision } from './worktree-branch-rename-decision-port';
import {
  returnedWorktreeRow,
  w5WorktreeOutcomeFromRow,
} from './worktree-update';
import { w5LifecycleReceiptCaller, type W5WireCall } from './w5-wire-call';
import type { WorktreeBranchRenameDecision } from './worktree-record-decisions';
import {
  routeWorktreeBranchRename,
  type BranchRenameRouteCaller,
} from './daemon-worktree-branch-rename-route';

export type WorktreeBranchRenameSource = 'desktop';

export interface WorktreeBranchRenameRequest extends W5BoundaryOptions {
  source: WorktreeBranchRenameSource;
  workspaceId: string;
  worktreeId: string;
  repoId?: string;
  newBranchName: string;
  wireCall?: W5WireCall;
}

export interface WorktreeBranchRenameGit {
  onRenamed?: () => void;
  renameCheckoutBranch(
    this: void,
    target: { workspaceId: string; worktreeId: string; repoId?: string },
    newBranchName: string,
  ): Promise<void>;
}

export interface WorktreeBranchRenameOutcome {
  branchName: string;
  worktree: WorktreeData | null;
}

export type WorktreeBranchRenameRefusal =
  | 'read-only-scope'
  | 'invalid-branch-name'
  | 'branch-unavailable'
  | 'checkout-unavailable'
  | 'not-found';

export class WorktreeBranchRenameRefusedError extends Error {
  constructor(
    readonly reason: WorktreeBranchRenameRefusal,
    message: string,
  ) {
    super(message);
    if (reason === 'invalid-branch-name' || reason === 'branch-unavailable')
      classifyError(this, 'input.not_accepted');
  }
}

function refuse(reason: WorktreeBranchRenameRefusal, message: string): never {
  throw new WorktreeBranchRenameRefusedError(reason, message);
}

function memberRepoId(
  request: WorktreeBranchRenameRequest,
): string | undefined {
  return request.repoId && request.repoId !== WORKSPACE_ROOT_REPO_ID
    ? request.repoId
    : undefined;
}

function resolveRenameCheckout(request: WorktreeBranchRenameRequest): string {
  const repoId = memberRepoId(request);
  if (repoId !== undefined) {
    return resolveWorkspaceMemberCheckoutDir(
      request.workspaceId,
      request.worktreeId,
      repoId,
    );
  }
  return resolveWorktreeCwd(request.workspaceId, request.worktreeId);
}

export async function renameWorktreeBranch(
  request: WorktreeBranchRenameRequest,
  git: WorktreeBranchRenameGit,
  routeCaller?: BranchRenameRouteCaller,
): Promise<WorktreeBranchRenameOutcome> {
  if (!request.wireCall) {
    const routed = await routeWorktreeBranchRename(request, routeCaller);
    if (routed !== undefined) return routed;
  }
  return withStorageAdmission([WORKTREE_LIST_STORAGE], async () => {
    const { workspaceId, worktreeId, repoId, newBranchName } = request;
    validateId(workspaceId, 'workspaceId');
    if (!isWritableScope(workspaceId)) {
      refuse('read-only-scope', READ_ONLY_SCOPE_ERROR);
    }
    validateId(worktreeId, 'worktreeId');
    if (repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID) {
      validateId(repoId, 'repoId');
    }

    const { expectedRevision, idempotencyKey, wireCall, ...parameters } =
      request;
    let live: WorktreeData | undefined;
    const outcome = await runW5BoundaryOperation(
      {
        operation: 'core.worktree.branch.rename',
        caller: w5LifecycleReceiptCaller(request.source, wireCall),
        idempotencyKey,
        parameters,
        admit: wireCall?.admit,
        isPreEffectRefusal: (error) =>
          error instanceof WorktreeBranchRenameRefusedError ||
          error instanceof W5RevisionConflictError,
      },
      decodeW5WorktreeBranchRenameOutcome,
      async (options, attempt) => {
        await checkW5ExpectedRevision(
          { kind: 'worktree', workspaceId, worktreeId },
          expectedRevision,
        );
        const checkout = resolveRenameCheckout(request);
        if (
          memberRepoId(request) !== undefined &&
          (await isInsideAnotherCheckout(checkout))
        ) {
          refuse('checkout-unavailable', MEMBER_CHECKOUT_UNAVAILABLE_MESSAGE);
        }
        const nameRefusal = await checkBranchNameForRename(
          checkout,
          newBranchName,
        );
        if (nameRefusal === 'invalid-branch-name') {
          refuse(
            'invalid-branch-name',
            `Invalid branch name: "${newBranchName}"`,
          );
        }
        if (nameRefusal === 'branch-unavailable') {
          refuse(
            'branch-unavailable',
            `Branch name "${newBranchName}" is already in use`,
          );
        }
        attempt?.beforeEffects();
        await git.renameCheckoutBranch(
          {
            workspaceId,
            worktreeId,
            ...(repoId === undefined ? {} : { repoId }),
          },
          newBranchName,
        );
        async function stageRenamedWorktree(): Promise<W5WorktreeBranchRenameOutcome> {
          const decision: WorktreeBranchRenameDecision = {
            kind: 'worktree.branch.rename',
            branchName: newBranchName,
            updatesSidebarBranch:
              repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID,
          };
          const recorded = await applyWorktreeBranchRenameDecision(
            { workspaceId, worktreeId },
            decision,
          );
          if (recorded.status === 'not-found' || recorded.worktree === null) {
            refuse(
              'not-found',
              `Worktree metadata not found for ${workspaceId}/${worktreeId}`,
            );
          }
          live = recorded.worktree;
          return {
            branchName: newBranchName,
            worktree: w5WorktreeOutcomeFromRow(recorded.worktree),
          };
        }
        try {
          const outcome = await withW5Commit(
            {
              ...options,
              locks: [
                {
                  kind: 'list',
                  path: w5RecordReadPaths.worktrees(workspaceId),
                },
              ],
              expectedRevisions: w5ExpectedRevision(
                { kind: 'worktree', workspaceId, worktreeId },
                expectedRevision,
              ),
            },
            stageRenamedWorktree,
          );
          git.onRenamed?.();
          return outcome;
        } catch (error) {
          if (
            error instanceof WorktreeBranchRenameRefusedError &&
            error.reason === 'not-found'
          )
            git.onRenamed?.();
          throw error;
        }
      },
    );
    return {
      ...outcome,
      worktree:
        outcome.worktree === null
          ? null
          : returnedWorktreeRow(
              workspaceId,
              outcome.worktree,
              live,
              idempotencyKey,
            ),
    };
  });
}
