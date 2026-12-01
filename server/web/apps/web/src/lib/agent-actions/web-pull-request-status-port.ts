import {
  AgentPullRequestStatusError,
  type AgentPullRequestRef,
  type AgentPullRequestStatusPort,
} from '@canopy/agent-actions';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import {
  cloudPullRequestStatusReader,
  type CloudPullRequestStatusReader,
} from '@/lib/cloud/cloud-pull-request-status';
import {
  GitHubApiError,
  GitHubRateLimitedError,
} from '@/lib/github/app-client';
import { isGitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import {
  isGitHubOwnerLogin,
  isGitHubRepositoryName,
} from '@/lib/github/repository-url';
import type { WebAgentActionHost } from './host-context';

const CONNECT_GITHUB =
  "The chat owner hasn't linked GitHub, or GitHub rejected it. Ask them to link GitHub in Settings → Connections, then retry.";
const NOT_AVAILABLE =
  "Reading pull requests from the agent isn't available here yet.";
const NO_SHELL_POLLING =
  "Don't poll GitHub from the shell; agents share the chat owner's GitHub rate limit.";

function labelOf(ref: AgentPullRequestRef): string {
  return `${ref.owner}/${ref.repo}#${String(ref.number)}`;
}

function notFound(label: string): AgentPullRequestStatusError {
  return new AgentPullRequestStatusError(
    'not_found',
    `GitHub pull request ${label} was not found. Check the reference; GitHub also reports a repository the chat owner's GitHub account can't access, or one the GitHub app isn't installed on, as not found.`,
  );
}

function rateLimited(
  label: string,
  retryAt: Date | undefined,
): AgentPullRequestStatusError {
  if (retryAt === undefined)
    return new AgentPullRequestStatusError(
      'rate_limited',
      `GitHub rate limited the read of ${label}. Try again in a few minutes. ${NO_SHELL_POLLING}`,
    );
  return new AgentPullRequestStatusError(
    'rate_limited',
    `GitHub reads for the chat owner are paused to protect their GitHub rate limit until ${retryAt.toISOString()}. Don't retry before then. ${NO_SHELL_POLLING}`,
    { retryAt },
  );
}

/** A GitHub or connection failure as the tool's typed refusal. */
function refusal(error: unknown, label: string): AgentPullRequestStatusError {
  if (error instanceof AgentPullRequestStatusError) return error;
  if (isGitHubCloudConnectionError(error)) {
    switch (error.code) {
      case 'github-rate-limited':
        return rateLimited(label, undefined);
      case 'github-unavailable':
      case 'github-cloud-adoption-pending':
        break;
      default:
        return new AgentPullRequestStatusError(
          'not_authenticated',
          CONNECT_GITHUB,
        );
    }
  }
  if (error instanceof GitHubRateLimitedError)
    return rateLimited(label, error.retryAt);
  if (error instanceof GitHubApiError) {
    switch (error.kind) {
      case 'rate-limited':
        return rateLimited(label, undefined);
      case 'unauthorized':
        return new AgentPullRequestStatusError(
          'not_authenticated',
          CONNECT_GITHUB,
        );
      case 'forbidden':
        return new AgentPullRequestStatusError(
          'permission_denied',
          `GitHub didn't let the chat owner's GitHub account read ${label}.`,
        );
      case 'not-found':
        return notFound(label);
      default:
        break;
    }
  }
  return new AgentPullRequestStatusError(
    'unavailable',
    `Couldn't read ${label} from GitHub. Try again in a few minutes.`,
  );
}

/**
 * GetGitHubPullRequestStatus for a cloud chat: the trusted host names the
 * owner whose GitHub credential reads; the tool input names only the pull
 * request.
 */
export function createWebPullRequestStatusPort(
  reader: CloudPullRequestStatusReader = cloudPullRequestStatusReader(),
  enabled: () => boolean = isCloudGitEnabled,
): AgentPullRequestStatusPort<WebAgentActionHost> {
  return {
    async read(ref, { host }) {
      if (!enabled())
        throw new AgentPullRequestStatusError('unavailable', NOT_AVAILABLE);
      const label = labelOf(ref);
      if (!isGitHubOwnerLogin(ref.owner) || !isGitHubRepositoryName(ref.repo))
        throw new AgentPullRequestStatusError(
          'invalid_reference',
          `${label} is not a GitHub.com repository name.`,
        );
      try {
        const status = await reader.read(host.user.id, ref);
        if (status === null) throw notFound(label);
        return status;
      } catch (error) {
        throw refusal(error, label);
      }
    },
  };
}
