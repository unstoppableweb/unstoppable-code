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

/**
 * The caller of a branch rename: the desktop renderer's branch dialogs today.
 * A closed set, so the later receipt (CAN-3805) can name it.
 */
export type WorktreeBranchRenameSource = 'desktop';

export interface WorktreeBranchRenameRequest extends W5BoundaryOptions {
  source: WorktreeBranchRenameSource;
  workspaceId: string;
  worktreeId: string;
  /**
   * The member repository whose branch is renamed, or the source-backed root;
   * absent for a single-repository worktree.
   */
  repoId?: string;
  newBranchName: string;
  /** A registered wire call's receipt scope and admission (W7b-4). */
  wireCall?: W5WireCall;
}

/**
 * The rename's one Git effect, injected so the command never runs Git
 * itself: `worker.git.branch.rename` on the desktop dispatcher today, and
 * the binding W5's daemon composition supplies later. It renames the current
 * branch of the checkout the ids name; a started rename is never aborted.
 */
export interface WorktreeBranchRenameGit {
  /** Publication after Git and metadata settle, before saving the keyed outcome. */
  onRenamed?: () => void;
  renameCheckoutBranch(
    this: void,
    target: { workspaceId: string; worktreeId: string; repoId?: string },
    newBranchName: string,
  ): Promise<void>;
}

export interface WorktreeBranchRenameOutcome {
  branchName: string;
  /** The persisted row after the rename. */
  worktree: WorktreeData | null;
}

export type WorktreeBranchRenameRefusal =
  | 'read-only-scope'
  | 'invalid-branch-name'
  | 'branch-unavailable'
  | 'checkout-unavailable'
  | 'not-found';

/**
 * The rename was refused. The name stays `Error`, so the message a renderer
 * sees is unchanged. A `not-found` refusal comes after the Git rename: the
 * branch was renamed, but the worktree has no row to record it on.
 */
export class WorktreeBranchRenameRefusedError extends Error {
  constructor(
    readonly reason: WorktreeBranchRenameRefusal,
    message: string,
  ) {
    super(message);
    // CAN-7293: a name Git refuses, or one another branch holds, is the
    // person's input to change, never a defect asking them to reload.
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

/**
 * `core.worktree.branch.rename` (CAN-3820), the typed in-process command
 * behind `worktree:rename-branch`. Admission (ids, the read-only
 * shared-container scope, the repository id) runs before any Git work; the
 * branch name is checked through Git in the target checkout, and the
 * checkout's branch renamed through the injected `git` port
 * (`worker.git.branch.rename`, CAN-5516); then the row is recorded under the
 * worktree list lock in one write, as a `worktree.branch.rename` decision
 * through the record decision port (W6f1): a root or single-repository rename
 * stores the sidebar `branchName`, and any rename clears the PR status, which
 * belonged to the old name. Optional keyed attempts reserve before Git and
 * save only the final outcome; repository locks cover metadata publication.
 * A failure after Git, including a missing row, keeps the rename and leaves a
 * keyed attempt recovery-required.
 */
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
        // The worker resolves the checkout again and guards its own answer.
        // A remap in between (repair, publish) can only pick the folder
        // readers now show for the same repository, which shares the refs
        // the name check below reads.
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
          // Git succeeded even if the row disappeared before publication.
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
