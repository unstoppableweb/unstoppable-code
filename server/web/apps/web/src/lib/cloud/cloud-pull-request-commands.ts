import { openGitHubUserClient } from '@/lib/github/user-client';
import { getBranchHead } from '@/lib/github/user-pull-requests';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { CloudPullRequestError } from './cloud-pull-request-errors';
import {
  createCloudPullRequest,
  readRemoteBehind,
  refreshCloudPullRequest,
  toCloudPullRequestGitHubError,
  type CloudPullRequestCreateExpectation,
  type CloudPullRequestView,
} from './cloud-pull-requests';
import {
  alignCloudWorktreeBase,
  mergeCloudPullRequest,
  type CloudPullRequestMergeExpectation,
  type CloudBaseAlignmentInput,
  type CloudBaseAlignmentOutcome,
} from './cloud-pull-request-merge';
import type { CloudPullRequestTarget } from './cloud-pull-request-target';
import {
  runCloudGitAction,
  type CloudGitActionInput,
  type CloudGitActionKind,
  type CloudGitActionResult,
} from './cloud-worktree-git-actions';

export type CloudPullRequestChainStep = CloudGitActionKind | 'create';

interface CloudPullRequestFollow {
  readonly operationId?: string;
  readonly operationStep?: CloudPullRequestChainStep;
}

export type CloudPullRequestCommand =
  | ({
      readonly action: 'create_auto';
      readonly idempotencyKey: string;
    } & CloudPullRequestFollow &
      CloudPullRequestCreateExpectation)
  | ({
      readonly action: 'commit';
      readonly idempotencyKey: string;
      readonly expectedBranch: string;
      readonly expectedHeadSha: string;
      readonly push: boolean;
      readonly pullFirst: boolean;
      readonly message?: string;
    } & CloudPullRequestFollow)
  | ({ readonly action: 'merge' } & CloudPullRequestMergeExpectation)
  | ({ readonly action: 'update_base_branch' } & CloudBaseAlignmentInput);

export type CloudPullRequestActionOutcome =
  | CloudBaseAlignmentOutcome
  | {
      readonly pending: true;
      readonly operationId: string | null;
      readonly step: CloudPullRequestChainStep;
      readonly headSha?: string;
      readonly view: null;
    }
  | {
      readonly pending: false;
      readonly view: CloudPullRequestView | null;
    };

export interface CloudWorktreeSample {
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly behind: boolean;
}

export interface CloudPullRequestCommandDeps {
  readonly branchPublishedAt: (
    target: CloudPullRequestTarget,
    branch: string,
    sha: string,
  ) => Promise<boolean>;
  readonly worktreeSample: (
    target: CloudPullRequestTarget,
  ) => Promise<CloudWorktreeSample>;
  readonly gitAction: (
    kind: CloudGitActionKind,
    target: CloudPullRequestTarget,
    input: CloudGitActionInput,
  ) => Promise<CloudGitActionResult>;
  readonly create: (
    target: CloudPullRequestTarget,
    expected: CloudPullRequestCreateExpectation,
  ) => Promise<CloudPullRequestView>;
  readonly merge: (
    target: CloudPullRequestTarget,
    expected: CloudPullRequestMergeExpectation,
  ) => Promise<CloudPullRequestView | null>;
  readonly alignBase: (
    target: CloudPullRequestTarget,
    input: CloudBaseAlignmentInput,
  ) => Promise<CloudBaseAlignmentOutcome>;
  readonly refresh: (
    target: CloudPullRequestTarget,
  ) => Promise<CloudPullRequestView>;
}

type ChainOutcome =
  | { readonly done: true; readonly headSha: string }
  | {
      readonly done: false;
      readonly operationId: string;
      readonly step: CloudGitActionKind;
    }
  | {
      readonly done: false;
      readonly operationId: null;
      readonly step: CloudPullRequestChainStep;
      readonly headSha: string;
    };

async function runChain(
  target: CloudPullRequestTarget,
  steps: readonly CloudGitActionKind[],
  input: {
    readonly idempotencyKey: string;
    readonly expectedBranch: string;
    readonly expectedHeadSha: string;
    readonly message?: string;
  } & CloudPullRequestFollow,
  deps: CloudPullRequestCommandDeps,
): Promise<ChainOutcome> {
  const base = {
    idempotencyKey: input.idempotencyKey,
    expectedBranch: input.expectedBranch,
  };
  let head = input.expectedHeadSha;
  let at = 0;
  if (input.operationStep !== undefined) {
    const named = input.operationStep;
    at = named === 'create' ? -1 : steps.indexOf(named);
    if (at < 0) throw new CloudPullRequestError('invalid-request');
  } else if (input.operationId !== undefined) {
    throw new CloudPullRequestError('invalid-request');
  }
  const step = steps[at];
  if (step === undefined) return { done: true, headSha: head };
  let result: CloudGitActionResult;
  try {
    result = await deps.gitAction(step, target, {
      ...base,
      expectedHeadSha: head,
      ...(input.operationId === undefined
        ? {}
        : { operationId: input.operationId }),
      ...(step === 'commit' && input.message !== undefined
        ? { message: input.message }
        : {}),
    });
  } catch (error) {
    if (
      step === 'commit' &&
      error instanceof CloudPullRequestError &&
      error.code === 'nothing-to-commit'
    ) {
      result = { status: 'succeeded', headSha: head };
    } else {
      throw error;
    }
  }
  if (result.status === 'pending') {
    return { done: false, operationId: result.operationId, step };
  }
  head = result.headSha ?? head;
  const next = steps[at + 1];
  return next === undefined
    ? { done: true, headSha: head }
    : { done: false, operationId: null, step: next, headSha: head };
}

function pending(
  outcome: Extract<ChainOutcome, { done: false }>,
): CloudPullRequestActionOutcome {
  return outcome.operationId === null
    ? {
        pending: true,
        operationId: null,
        step: outcome.step,
        headSha: outcome.headSha,
        view: null,
      }
    : {
        pending: true,
        operationId: outcome.operationId,
        step: outcome.step,
        view: null,
      };
}

async function runCreateChain(
  target: CloudPullRequestTarget,
  command: Extract<CloudPullRequestCommand, { action: 'create_auto' }>,
  deps: CloudPullRequestCommandDeps,
): Promise<ChainOutcome> {
  const input = { ...command, expectedBranch: command.expectedHeadBranch };
  const step = command.operationStep;
  if (step !== undefined) {
    if (step === 'create') {
      return { done: true, headSha: command.expectedHeadSha };
    }
    const steps: readonly CloudGitActionKind[] =
      step === 'commit' ? ['commit', 'push'] : [step];
    const chain = await runChain(target, steps, input, deps);
    if (!chain.done) return chain;
    if (step !== 'pull') {
      return {
        done: false,
        operationId: null,
        step: 'create',
        headSha: chain.headSha,
      };
    }
    const { dirty } = await deps.worktreeSample(target);
    return {
      done: false,
      operationId: null,
      step: dirty ? 'commit' : 'push',
      headSha: chain.headSha,
    };
  }
  const base = target.repository.baseBranch;
  if (command.expectedBaseBranch !== base) {
    throw new CloudPullRequestError('stale-state');
  }
  if (command.expectedHeadBranch === base) {
    throw new CloudPullRequestError('base-branch');
  }
  const sample = await deps.worktreeSample(target);
  if (sample.branch === null) throw new CloudPullRequestError('detached-head');
  if (sample.branch === base) throw new CloudPullRequestError('base-branch');
  if (sample.branch !== command.expectedHeadBranch) {
    throw new CloudPullRequestError('stale-state');
  }
  let steps: readonly CloudGitActionKind[];
  if (sample.behind) {
    steps = sample.dirty ? ['pull', 'commit', 'push'] : ['pull', 'push'];
  } else if (sample.dirty) {
    steps = ['commit', 'push'];
  } else {
    const published = await deps.branchPublishedAt(
      target,
      command.expectedHeadBranch,
      command.expectedHeadSha,
    );
    steps = published ? [] : ['push'];
  }
  const chain = await runChain(target, steps, input, deps);
  if (chain.done) {
    return {
      done: false,
      operationId: null,
      step: 'create',
      headSha: chain.headSha,
    };
  }
  return chain;
}

export async function runCloudPullRequestAction(
  target: CloudPullRequestTarget,
  command: CloudPullRequestCommand,
  deps: CloudPullRequestCommandDeps = defaultCloudPullRequestCommandDeps(),
): Promise<CloudPullRequestActionOutcome> {
  switch (command.action) {
    case 'create_auto': {
      const chain = await runCreateChain(target, command, deps);
      if (!chain.done) return pending(chain);
      return {
        pending: false,
        view: await deps.create(target, {
          expectedBaseBranch: command.expectedBaseBranch,
          expectedHeadBranch: command.expectedHeadBranch,
          expectedHeadSha: chain.headSha,
        }),
      };
    }
    case 'commit': {
      const steps: CloudGitActionKind[] = [
        ...(command.pullFirst ? (['pull'] as const) : []),
        'commit',
        ...(command.push ? (['push'] as const) : []),
      ];
      const chain = await runChain(target, steps, command, deps);
      if (!chain.done) return pending(chain);
      return {
        pending: false,
        view: await deps.refresh(target).catch((): null => null),
      };
    }
    case 'merge':
      return {
        pending: false,
        view: await deps.merge(target, {
          expectedPrNumber: command.expectedPrNumber,
          expectedBaseBranch: command.expectedBaseBranch,
          expectedHeadBranch: command.expectedHeadBranch,
          expectedHeadSha: command.expectedHeadSha,
        }),
      };
    case 'update_base_branch':
      return deps.alignBase(target, {
        expectedPrNumber: command.expectedPrNumber,
        baseBranch: command.baseBranch,
        idempotencyKey: command.idempotencyKey,
        ...(command.operationId === undefined
          ? {}
          : { operationId: command.operationId }),
      });
  }
}

async function sampleWorktree(
  target: CloudPullRequestTarget,
): Promise<CloudWorktreeSample> {
  let status;
  try {
    status = await getCoreFacade().getSessionGitStatus(
      target.coreAccountId,
      target.coreSessionId,
      { key: 'cloud', wake: true, repoId: target.repository.coreRepoId },
    );
  } catch (error) {
    if (error instanceof CoreApiError) {
      throw new CloudPullRequestError('repository-not-ready', { cause: error });
    }
    throw error;
  }
  const entry = status.repositories.find(
    (repository) => repository.repoId === target.repository.coreRepoId,
  );
  if (entry?.state !== 'OK') {
    throw new CloudPullRequestError('repository-not-ready');
  }
  return {
    branch: entry.branch,
    dirty: entry.dirty,
    behind: (entry.behind ?? 0) > 0 || (await remoteBehind(target, entry)) > 0,
  };
}

async function remoteBehind(
  target: CloudPullRequestTarget,
  git: Parameters<typeof readRemoteBehind>[2],
): Promise<number> {
  try {
    const { client } = await openGitHubUserClient(target.userId);
    return await readRemoteBehind(target, client, git, null);
  } catch (error) {
    throw toCloudPullRequestGitHubError(error);
  }
}

export function defaultCloudPullRequestCommandDeps(): CloudPullRequestCommandDeps {
  return {
    branchPublishedAt: async (target, branch, sha) => {
      try {
        const { client } = await openGitHubUserClient(target.userId);
        const head = await getBranchHead(client, {
          owner: target.repository.owner,
          repo: target.repository.name,
          branch,
        });
        return head === sha;
      } catch (error) {
        throw toCloudPullRequestGitHubError(error);
      }
    },
    worktreeSample: sampleWorktree,
    gitAction: (kind, target, input) => runCloudGitAction(kind, target, input),
    create: (target, expected) => createCloudPullRequest(target, expected),
    merge: (target, expected) => mergeCloudPullRequest(target, expected),
    alignBase: (target, input) => alignCloudWorktreeBase(target, input),
    refresh: (target) => refreshCloudPullRequest(target),
  };
}
