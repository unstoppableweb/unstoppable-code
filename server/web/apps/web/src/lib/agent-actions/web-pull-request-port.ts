import {
  AgentPortError,
  type AgentActionErrorCode,
  type AgentPullRequestPort,
} from '@canopy/agent-actions';
import {
  defaultCloudPullRequestCommandDeps,
  runCloudPullRequestAction,
  type CloudPullRequestCommand,
  type CloudPullRequestCommandDeps,
} from '@/lib/cloud/cloud-pull-request-commands';
import {
  CloudPullRequestError,
  type CloudPullRequestErrorCode,
} from '@/lib/cloud/cloud-pull-request-errors';
import { resolveCloudPullRequestTarget } from '@/lib/cloud/cloud-pull-request-target';
import { refreshCloudPullRequest } from '@/lib/cloud/cloud-pull-requests';
import { runCloudGitAction } from '@/lib/cloud/cloud-worktree-git-actions';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { setTimeout as sleep } from 'node:timers/promises';
import { agentActionUuid, type WebAgentActionHost } from './host-context';

const CHAIN_BUDGET_MS = 60_000;
const PENDING_RETRY_MS = 3_000;

const NOT_AVAILABLE =
  "Opening pull requests from the agent isn't available here yet. Ask the user to use the Create PR button in the chat header.";
const CONNECT_GITHUB =
  "The user hasn't linked GitHub. Ask them to link GitHub in Settings → Git, then retry.";

const REFUSALS: Partial<
  Record<
    CloudPullRequestErrorCode,
    readonly [AgentActionErrorCode, boolean, string?]
  >
> = {
  'not-found': [
    'invalid_target',
    false,
    "This chat isn't in a GitHub repository worktree, so there is no pull request to open.",
  ],
  'invalid-request': ['surface_unavailable', false, NOT_AVAILABLE],
  'stale-state': ['stale_ui_state', true],
  'github-disconnected': ['authentication_failed', false, CONNECT_GITHUB],
  'github-needs-reauth': ['authentication_failed', false, CONNECT_GITHUB],
  'github-forbidden': ['authorization_conflict', false],
  'github-rate-limited': ['quota_exceeded', true],
  'git-busy': [
    'in_progress',
    true,
    'Another git operation is running in this worktree. Retry shortly.',
  ],
  'worktree-busy': [
    'in_progress',
    true,
    'The worktree is busy with another operation. Retry shortly.',
  ],
  'github-auth-pending': [
    'in_progress',
    true,
    'A previous GitHub step for this worktree is still finishing. Retry shortly.',
  ],
  'git-network-unavailable': ['surface_unavailable', false],
  'push-rejected': [
    'execution_failed',
    false,
    "GitHub rejected the push. The commits are still in the worktree. Don't retry: tell the user the push was rejected.",
  ],
  'push-rejected-workflow': [
    'authorization_conflict',
    false,
    "GitHub rejected the push because it changes files under .github/workflows, which the GitHub app isn't allowed to update. The commits are still in the worktree. Don't retry: tell the user, who can take the workflow change out of the branch.",
  ],
  'push-rejected-protected-branch': [
    'authorization_conflict',
    false,
    "GitHub rejected the push because the branch is protected. The commits are still in the worktree. Don't retry: tell the user.",
  ],
  'no-changes': ['validation_failed', false],
  'base-branch': [
    'invalid_target',
    false,
    'The worktree is on its base branch. Switch to a feature branch, then retry.',
  ],
  'detached-head': ['invalid_target', false],
  cancelled: ['execution_failed', false],
};

function refusal(error: CloudPullRequestError): AgentPortError {
  if (error.code === 'repository-required') {
    return new AgentPortError(
      'unsupported_action',
      `This worktree has more than one repository (${error.repositoryNames.join(', ')}), and the agent can't choose one. Ask the user to use the Create PR button in the chat header, which opens a pull request in each repository with changes.`,
      false,
    );
  }
  const [code, retryable, message] = REFUSALS[error.code] ?? [
    'surface_unavailable',
    true,
  ];
  return new AgentPortError(code, message ?? error.message, retryable);
}

export const webPullRequestPort: AgentPullRequestPort<WebAgentActionHost> = {
  async create(idempotencyKey, { host, signal }) {
    if (!isCloudGitEnabled()) {
      throw new AgentPortError('unsupported_action', NOT_AVAILABLE);
    }
    const resolveTarget = () =>
      resolveCloudPullRequestTarget(
        { id: host.user.id, isAnonymous: false },
        host.chat.chatId,
      );
    try {
      let target = await resolveTarget();
      const before = await refreshCloudPullRequest(target);
      const headSha = before.git?.headSha ?? null;
      if (headSha === null)
        throw new CloudPullRequestError('repository-not-ready');
      const branch = before.git?.branch ?? null;
      if (branch === null) throw new CloudPullRequestError('detached-head');
      const start: Extract<CloudPullRequestCommand, { action: 'create_auto' }> =
        {
          action: 'create_auto',
          idempotencyKey: agentActionUuid(idempotencyKey),
          expectedBaseBranch: target.repository.baseBranch,
          expectedHeadBranch: branch,
          expectedHeadSha: headSha,
        };
      const deps: CloudPullRequestCommandDeps = {
        ...defaultCloudPullRequestCommandDeps(),
        gitAction: (kind, at, input) =>
          runCloudGitAction(kind, at, { ...input, allowActiveTurn: true }),
      };
      const deadline = Date.now() + CHAIN_BUDGET_MS;
      let command = start;
      for (;;) {
        if (signal?.aborted) throw new CloudPullRequestError('cancelled');
        const outcome = await runCloudPullRequestAction(target, command, deps);
        if (!outcome.pending) {
          const status = outcome.view?.status;
          if (typeof status?.number !== 'number' || status.url === undefined) {
            throw new CloudPullRequestError('github-unavailable');
          }
          return {
            number: status.number,
            url: status.url,
            created: status.number !== before.status?.number,
          };
        }
        if (Date.now() >= deadline) {
          throw new AgentPortError(
            'timeout',
            'Still committing and pushing. Call pull_request.create again to finish.',
            true,
          );
        }
        if (outcome.operationId !== null) {
          await sleep(PENDING_RETRY_MS, undefined, { signal }).catch(
            () => undefined,
          );
        }
        target = await resolveTarget();
        command = {
          ...start,
          ...(outcome.operationId === null
            ? {}
            : { operationId: outcome.operationId }),
          ...(outcome.step === undefined
            ? {}
            : { operationStep: outcome.step }),
          ...(outcome.headSha === undefined
            ? {}
            : { expectedHeadSha: outcome.headSha }),
        };
      }
    } catch (error) {
      if (error instanceof CloudPullRequestError) throw refusal(error);
      throw error;
    }
  },
};
