import { getGitHubPullRequestStatusInputSchema } from '@canopy/agent-actions/tools/pull-request-status';
import { GitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import { parseGitHubPullRequestReference } from '@canopy/protocol/portable-tasks/pull-request-reference';
import type { CanopyToolTextResult } from './executor-ports';

interface CanopyToolPullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

export type CanopyToolPullRequestStatusReader = (
  ref: CanopyToolPullRequestRef,
  signal: AbortSignal | undefined,
) => Promise<object & { readonly ref: CanopyToolPullRequestRef }>;

type FailureCode =
  | 'invalid_input'
  | 'invalid_reference'
  | 'rate_limited'
  | 'not_found'
  | 'permission_denied'
  | 'not_authenticated'
  | 'unavailable';

interface Failure {
  ok: false;
  code: FailureCode;
  message: string;
  retryAt?: string;
  retryAfterSeconds?: number;
}

function failure(value: Failure): CanopyToolTextResult {
  return { text: JSON.stringify(value), isError: true };
}

function rateLimitedFailure(
  error: GitHubBrokerError,
  label: string,
  nowMs: number,
  appName: string,
): Failure {
  const retryAt = error.retryAt;
  if (retryAt === undefined || retryAt <= nowMs) {
    return {
      ok: false,
      code: 'rate_limited',
      message: `GitHub rate limited the read of ${label}. Try again in a few minutes. Do not poll GitHub from the shell; agents and ${appName} share one GitHub rate limit.`,
    };
  }
  const retryAtIso = new Date(retryAt).toISOString();
  const retryAfterSeconds = Math.ceil((retryAt - nowMs) / 1000);
  return {
    ok: false,
    code: 'rate_limited',
    message: `GitHub reads are paused to protect the shared GitHub rate limit until ${retryAtIso} (about ${retryAfterSeconds} seconds from now). Do not retry before then or poll GitHub from the shell. Call this again after that time, or use WatchGitHubItems to be notified when the pull request changes.`,
    retryAt: retryAtIso,
    retryAfterSeconds,
  };
}

function readFailure(
  error: unknown,
  label: string,
  nowMs: number,
  appName: string,
): Failure {
  if (error instanceof GitHubBrokerError) {
    switch (error.code) {
      case 'rate_limited':
        return rateLimitedFailure(error, label, nowMs, appName);
      case 'not_found':
        return {
          ok: false,
          code: 'not_found',
          message: `GitHub pull request ${label} was not found. Check the reference; GitHub also reports a private repository the connected account cannot access as not found.`,
        };
      case 'permission_denied':
        return {
          ok: false,
          code: 'permission_denied',
          message: `The GitHub account connected to ${appName} is not allowed to read ${label}.`,
        };
      case 'not_authenticated':
        return {
          ok: false,
          code: 'not_authenticated',
          message: `GitHub is not connected to ${appName}, or its credential was rejected. Ask the user to reconnect GitHub.`,
        };
      default:
        break;
    }
  }
  const detail = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    code: 'unavailable',
    message: `Could not read ${label} from GitHub: ${detail}`,
  };
}

export async function executeCanopyToolPullRequestStatus(
  rawArgs: unknown,
  options: {
    readonly read: CanopyToolPullRequestStatusReader;
    readonly appName: string;
    readonly signal?: AbortSignal;
    readonly now?: () => number;
  },
): Promise<CanopyToolTextResult> {
  const parsed = getGitHubPullRequestStatusInputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return failure({
      ok: false,
      code: 'invalid_input',
      message:
        'Invalid arguments for GetGitHubPullRequestStatus. Pass {"pullRequest":"<PR URL or owner/repository#number>"}.',
    });
  }
  const reference = parseGitHubPullRequestReference(parsed.data.pullRequest);
  if (!reference.ok) {
    return failure({
      ok: false,
      code: 'invalid_reference',
      message: reference.message,
    });
  }
  const [owner = '', repo = ''] = reference.value.repository.split('/');
  const label = `${reference.value.repository}#${reference.value.number}`;
  const now = options.now ?? Date.now;
  try {
    const { ref, ...status } = await options.read(
      { owner, repo, number: reference.value.number },
      options.signal,
    );
    return {
      text: JSON.stringify({
        ok: true,
        pullRequest: {
          repository: `${ref.owner}/${ref.repo}`,
          number: ref.number,
          ...status,
        },
      }),
    };
  } catch (error) {
    return failure(readFailure(error, label, now(), options.appName));
  }
}
