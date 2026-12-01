import { isExplicitWorktreeBaseBranch } from '@canopy/protocol/remote-control/shell';
import type { From } from '@canopy/protocol/portable-tasks';
import { parseTaskPullRequestReference } from '@canopy/protocol/portable-tasks/pull-request-reference';
import type { CloudWorktreeCreateRequest } from '@/lib/cloud/cloud-worktree-contracts';
import {
  CloudPullRequestSourceError,
  resolveCloudPullRequestSource,
} from '@/lib/cloud/cloud-pull-request-source';
import { toolError, type ToolError } from '../../tool-errors';

const INVALID_PULL_REQUEST_MESSAGE =
  'Use a pull request number such as 123 or #123, or a github.com pull request URL.';
const FOREIGN_PULL_REQUEST_MESSAGE =
  'The pull request belongs to another repository.';
const INVALID_PROJECT_PULL_REQUEST_MESSAGE =
  'This task request does not suit the project.';

/** A cloud worktree names remote branches without the `origin/` a desktop target may carry. */
function cloudBranchName(target: string): string {
  return target.startsWith('origin/') ? target.slice('origin/'.length) : target;
}

export type CloudTaskCreateSourceInput = {
  readonly from?: From;
  readonly userId: number;
  readonly workspaceExternalId: string;
  readonly projectRepository: { readonly owner: string; readonly repo: string };
};

export type CloudTaskCreateSourceResult =
  | {
      readonly ok: true;
      readonly checkout: CloudWorktreeCreateRequest['checkout'];
      readonly expectedRootHeadSha?: string;
    }
  | { readonly ok: false; readonly error: ToolError };

export async function resolveCloudTaskCreateSource(
  input: CloudTaskCreateSourceInput,
): Promise<CloudTaskCreateSourceResult> {
  const from = input.from ?? { kind: 'default' };
  if (from.kind === 'default') {
    return { ok: true, checkout: { kind: 'new-branch' } };
  }
  if (
    (from.kind === 'branch' || from.kind === 'base_branch') &&
    isExplicitWorktreeBaseBranch(from.target)
  ) {
    // Cloud refs are listed by bare name; `local:`/`remote:` targets are a
    // connected-host contract (task_create_exact_refs_v1).
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Exact branch targets are unavailable on this host.',
      ),
    };
  }
  if (from.kind === 'branch') {
    return {
      ok: true,
      checkout: {
        kind: 'existing-branch',
        branchName: cloudBranchName(from.target),
      },
    };
  }
  if (from.kind === 'base_branch') {
    return {
      ok: true,
      checkout: {
        kind: 'new-branch',
        baseBranch: cloudBranchName(from.target),
      },
    };
  }

  const reference = parseTaskPullRequestReference(from.target);
  if (reference === null) {
    return {
      ok: false,
      error: toolError('invalid_argument', INVALID_PULL_REQUEST_MESSAGE),
    };
  }
  const qualified =
    reference.owner !== undefined || reference.repo !== undefined;
  if (
    qualified &&
    (reference.owner === undefined ||
      reference.repo === undefined ||
      reference.owner.toLowerCase() !==
        input.projectRepository.owner.toLowerCase() ||
      reference.repo.toLowerCase() !==
        input.projectRepository.repo.toLowerCase())
  ) {
    return {
      ok: false,
      error: toolError('invalid_argument', FOREIGN_PULL_REQUEST_MESSAGE),
    };
  }

  let source;
  try {
    source = await resolveCloudPullRequestSource({
      userId: input.userId,
      workspaceExternalId: input.workspaceExternalId,
      number: reference.number,
    });
  } catch (error) {
    if (error instanceof CloudPullRequestSourceError) {
      if (error.code === 'pr_not_found') {
        return {
          ok: false,
          error: toolError(
            'not_found',
            'The selected branch or pull request could not be found.',
          ),
        };
      }
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          qualified
            ? FOREIGN_PULL_REQUEST_MESSAGE
            : INVALID_PROJECT_PULL_REQUEST_MESSAGE,
        ),
      };
    }
    return {
      ok: false,
      error: toolError(
        'unavailable',
        'Pull request source could not be loaded.',
      ),
    };
  }

  // `base_pr` starts a new branch from the pull request's head, as on desktop.
  if (from.kind === 'base_pr') {
    return {
      ok: true,
      checkout: { kind: 'new-branch', baseBranch: source.headBranch },
    };
  }
  return {
    ok: true,
    checkout: {
      kind: 'existing-branch',
      branchName: source.headBranch,
    },
    expectedRootHeadSha: source.headSha,
  };
}
