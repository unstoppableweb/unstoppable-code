import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskPullRequestGetInput,
  HostTaskPullRequestGetResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import {
  pullRequestResultSchema,
  type PullRequestSummary,
} from '@canopy/protocol/portable-tasks';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { iso, name, remoteNotFound } from './projection';
import { enforceLiveReadRate } from '../../limits/live-reads';
import { readDirectHost } from './direct-reads';
import { desktopRpcMetadata, openDirectSession } from './target';

type PullRequestGetInput = HostTaskPullRequestGetInput;
type PullRequestGetOutput = z.infer<typeof pullRequestResultSchema>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = name(value, '', maxLength);
  return cleaned.length > 0 ? cleaned : null;
}

function httpsUrl(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    return null;
  }
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.length === 0 ||
      parsed.username.length > 0 ||
      parsed.password.length > 0
    ) {
      return null;
    }
    const normalized = parsed.toString();
    return normalized.length <= 2048 ? normalized : null;
  } catch {
    return null;
  }
}

// The desktop's getPrState reports an open draft pull request as 'draft'.
function pullRequestState(value: unknown): string | null {
  if (
    value === 'open' ||
    value === 'draft' ||
    value === 'closed' ||
    value === 'merged'
  ) {
    return value;
  }
  return null;
}

function checkStatus(value: unknown): PullRequestSummary['checkStatus'] {
  if (
    value === 'passing' ||
    value === 'failing' ||
    value === 'pending' ||
    value === 'neutral' ||
    value === 'none'
  ) {
    return value;
  }
  return null;
}

function reviewStatus(value: unknown): PullRequestSummary['reviewStatus'] {
  if (
    value === 'approved' ||
    value === 'changes-requested' ||
    value === 'pending' ||
    value === 'none'
  ) {
    return value;
  }
  return null;
}

function pullRequestSummary(value: unknown): PullRequestSummary | null {
  if (!record(value)) return null;
  const number =
    typeof value.number === 'number' &&
    Number.isSafeInteger(value.number) &&
    value.number > 0
      ? value.number
      : null;
  const url = httpsUrl(value.url);
  // The desktop sends a PR state for every worktree; one with neither a number
  // nor a URL has no pull request.
  if (number === null && url === null) return null;
  return {
    number,
    url,
    title: safeText(value.title, 300),
    state: pullRequestState(value.state),
    baseBranch: safeText(value.baseBranch, 255),
    headBranch: safeText(value.headBranch, 255),
    checkStatus: checkStatus(value.checkStatus),
    reviewStatus: reviewStatus(value.reviewStatus),
    hasConflicts:
      typeof value.hasConflicts === 'boolean' ? value.hasConflicts : null,
    mergeReady: typeof value.mergeReady === 'boolean' ? value.mergeReady : null,
    commentCount:
      typeof value.commentCount === 'number' &&
      Number.isSafeInteger(value.commentCount) &&
      value.commentCount >= 0
        ? value.commentCount
        : null,
    updatedAt: iso(value.updatedAt),
  };
}

function readFailure(error: ToolError): ToolError {
  if (error.code === 'host_offline') {
    return {
      ...toolError('host_offline', 'This host is offline.'),
      ...(error.lastSeenAt === undefined
        ? {}
        : { lastSeenAt: error.lastSeenAt }),
    };
  }
  if (error.code === 'host_rate_limited') {
    return toolError(
      'host_rate_limited',
      'The live read limit has been reached.',
      error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds },
    );
  }
  if (error.code === 'deadline_exceeded') {
    return toolError(
      'deadline_exceeded',
      'The pull request read did not complete in time.',
    );
  }
  if (error.code === 'capability_missing') {
    return toolError(
      'capability_missing',
      'This host cannot refresh pull request status.',
    );
  }
  if (error.code === 'not_found') return remoteNotFound().error;
  return toolError('unavailable', 'Pull request status could not be loaded.');
}

function unavailable(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('unavailable', 'Pull request status could not be loaded.'),
  };
}

/**
 * A direct remote's pull request status: always read live from the computer
 * (`github:get-pr-state`, the read Portal's `pr` refresh runs), projected as
 * the Portal entity is. An explicit `noCache` read is charged to the
 * connection's live-read limit, as Portal's refresh is.
 */
async function directPullRequest(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  target: {
    projectId: string;
    worktreeId: string;
    localWorkspaceId: string;
    localWorktreeId: string;
    noCache: boolean;
  },
): Promise<ToolServiceOutcome<PullRequestGetOutput>> {
  if (target.noCache) {
    const admitted = await enforceLiveReadRate({
      agentConnectionId: context.connection.externalId,
      ...(context.policy.limits?.liveReadsPerMinute === undefined
        ? {}
        : { liveReadsPerMinute: context.policy.limits.liveReadsPerMinute }),
    });
    if (!admitted.ok) return { ok: false, error: readFailure(admitted.error) };
  }
  const read = await readDirectHost(
    () => openDirectSession(remote),
    (session) =>
      session.host.pullRequestState({
        projectId: target.localWorkspaceId,
        worktreeId: target.localWorktreeId,
      }),
  );
  if (!read.ok) return read;
  return {
    ok: true,
    output: {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      pullRequest: pullRequestSummary(read.value),
      ...desktopRpcMetadata(null, new Date()),
    },
    text: 'Loaded pull request status.',
  };
}
/** Shared pull request status core for the legacy and host-selected tools. */
async function pullRequestGet(
  input: PullRequestGetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<PullRequestGetOutput>> {
  try {
    const resolved = await resolveConnectedContentTarget(
      context,
      input,
      remote,
      true,
    );
    if (!resolved.ok) return resolved;
    const { target } = resolved;
    if (target.worktreeId === null || target.localWorktreeId === null) {
      return remoteNotFound();
    }
    return await directPullRequest(context, target.remote, {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      localWorkspaceId: target.localWorkspaceId,
      localWorktreeId: target.localWorktreeId,
      noCache: input.noCache,
    });
  } catch {
    return unavailable();
  }
}

export const connectedTaskPullRequestGetRoute: ConnectedHostRoute<
  HostTaskPullRequestGetInput,
  HostTaskPullRequestGetResult
> = {
  connected: async (input, context, remote) => {
    const outcome = await pullRequestGet(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: {
        ...outcome.output,
        host: input.host,
        pullRequest:
          outcome.output.pullRequest === null
            ? null
            : { ...outcome.output.pullRequest, host: input.host },
        ...projectContentMetadata(outcome.output),
      },
      text: outcome.text,
    };
  },
};
