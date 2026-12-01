// ---------------------------------------------------------------------------
// Pull request status for cloud agents (CAN-6312). Server-only.
//
// GetGitHubPullRequestStatus reads one GitHub.com pull request with the
// calling chat owner's own GitHub user token (the credential cloud git and
// pull_request.create use), so GitHub answers only what that user may see.
// Any repository the owner can read is allowed; it need not be the chat's.
//
// Reads are shared per credential, never across users: concurrent reads of
// one pull request join one GraphQL request, and a result stays fresh as the
// desktop read model keeps it (15 s while an open pull request has pending
// checks, 10 min once merged, else 60 s; a not-found answer 60 s). The cache
// is per process and bounded; errors are never cached. Opening the client
// still runs for a cached answer, so a disconnected owner is refused even
// then. A GraphQL rate limit, which GitHub answers with HTTP 200 so the
// client's own pause never sees it, pauses that credential's reads here.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  AgentPullRequestChecksSummary,
  AgentPullRequestRef,
  AgentPullRequestStatus,
} from '@canopy/agent-actions';
import {
  GitHubApiError,
  GitHubRateLimitedError,
} from '@/lib/github/app-client';
import type { OpenedGitHubUserClient } from '@/lib/github/user-client';
import {
  readPullRequestStatus,
  type GitHubCheckContext,
  type GitHubPullRequestStatusRead,
} from '@/lib/github/user-pull-requests';

export const CLOUD_PULL_REQUEST_STATUS_PENDING_TTL_MS = 15_000;
export const CLOUD_PULL_REQUEST_STATUS_TTL_MS = 60_000;
export const CLOUD_PULL_REQUEST_STATUS_MERGED_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 500;
const MAX_TITLE_LENGTH = 1_024;
const MAX_CHECK_NAME_LENGTH = 200;
const MAX_FAILED_NAMES = 20;
/** Pause after a rate limit that names no reset, as the user client does. */
const RATE_LIMIT_PAUSE_MS = 60_000;

export interface CloudPullRequestStatusDeps {
  /** The user's GitHub client; throws when GitHub is not connected. */
  readonly openGitHub: (userId: number) => Promise<OpenedGitHubUserClient>;
  readonly now: () => number;
}

export interface CloudPullRequestStatusReader {
  /** Null when GitHub has no such pull request the user can see. */
  read(
    userId: number,
    ref: AgentPullRequestRef,
  ): Promise<AgentPullRequestStatus | null>;
}

interface CacheEntry {
  readonly status: AgentPullRequestStatus | null;
  readonly atMs: number;
}

const PASSED_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

type CheckOutcome = 'passed' | 'failed' | 'pending';

function outcomeOf(context: GitHubCheckContext): CheckOutcome {
  if (context.kind === 'check-run') {
    if (context.status !== 'COMPLETED') return 'pending';
    return context.conclusion !== null &&
      PASSED_CONCLUSIONS.has(context.conclusion)
      ? 'passed'
      : 'failed';
  }
  if (context.state === 'SUCCESS') return 'passed';
  if (context.state === 'PENDING' || context.state === 'EXPECTED')
    return 'pending';
  return 'failed';
}

function rollupState(
  state: string | null,
): AgentPullRequestChecksSummary['state'] | null {
  if (state === 'SUCCESS') return 'success';
  if (state === 'FAILURE' || state === 'ERROR') return 'failure';
  if (state === 'PENDING' || state === 'EXPECTED') return 'pending';
  return null;
}

function noChecks(available: boolean): AgentPullRequestChecksSummary {
  return {
    state: 'none',
    total: 0,
    passed: 0,
    failed: 0,
    pending: 0,
    failedNames: [],
    available,
  };
}

/** Head commit checks, as the desktop read model counts them. */
function checksSummary(
  checks: GitHubPullRequestStatusRead['checks'],
): AgentPullRequestChecksSummary {
  if (checks === 'withheld') return noChecks(false);
  if (checks === null) return noChecks(true);
  const counts: Record<CheckOutcome, number> = {
    passed: 0,
    failed: 0,
    pending: 0,
  };
  const failedNames: string[] = [];
  for (const context of checks.contexts) {
    const outcome = outcomeOf(context);
    counts[outcome] += 1;
    const name = context.name.slice(0, MAX_CHECK_NAME_LENGTH);
    if (
      outcome === 'failed' &&
      name !== '' &&
      failedNames.length < MAX_FAILED_NAMES &&
      !failedNames.includes(name)
    )
      failedNames.push(name);
  }
  const counted = counts.passed + counts.failed + counts.pending;
  const derived: AgentPullRequestChecksSummary['state'] =
    counts.failed > 0
      ? 'failure'
      : counts.pending > 0
        ? 'pending'
        : counts.passed > 0
          ? 'success'
          : 'none';
  return {
    state: rollupState(checks.state) ?? derived,
    total: Math.max(checks.totalCount, counted),
    ...counts,
    failedNames,
    available: true,
  };
}

const REVIEW_DECISIONS = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  REVIEW_REQUIRED: 'review_required',
} as const;

const MERGEABLE = {
  MERGEABLE: 'mergeable',
  CONFLICTING: 'conflicting',
  UNKNOWN: 'unknown',
} as const;

const STATES = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const;

/** GitHub's read as the agent-facing status, stamped with its read time. */
export function projectCloudPullRequestStatus(
  read: GitHubPullRequestStatusRead,
  fetchedAt: string,
): AgentPullRequestStatus {
  return {
    url: read.url,
    title: read.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH),
    state: STATES[read.state],
    isDraft: read.isDraft,
    headBranch: read.headRefName,
    baseBranch: read.baseRefName,
    headSha: read.headRefOid,
    headRepository: read.headRepository,
    mergeable: MERGEABLE[read.mergeable],
    reviewDecision:
      read.reviewDecision === null
        ? null
        : REVIEW_DECISIONS[read.reviewDecision],
    checks: checksSummary(read.checks),
    mergeQueue: {
      inQueue: read.inMergeQueue,
      position: read.inMergeQueue ? read.mergeQueuePosition : null,
    },
    fetchedAt,
  };
}

/** How long a status stays fresh: merged ones cannot change, pending do. */
function ttlMs(status: AgentPullRequestStatus | null): number {
  if (status === null) return CLOUD_PULL_REQUEST_STATUS_TTL_MS;
  if (status.state === 'merged') return CLOUD_PULL_REQUEST_STATUS_MERGED_TTL_MS;
  if (status.state === 'open' && status.checks.state === 'pending')
    return CLOUD_PULL_REQUEST_STATUS_PENDING_TTL_MS;
  return CLOUD_PULL_REQUEST_STATUS_TTL_MS;
}

/** A reader with its own cache; production uses one per process. */
export function createCloudPullRequestStatusReader(
  deps: CloudPullRequestStatusDeps,
): CloudPullRequestStatusReader {
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<CacheEntry>>();
  const pausedUntil = new Map<string, number>();

  function rateLimited(retryAtMs: number): GitHubRateLimitedError {
    return new GitHubRateLimitedError(
      'GitHub rate limit',
      429,
      new Date(retryAtMs),
    );
  }

  /** Records a rate limit for the credential, as a timed error. */
  function pause(credential: string, error: unknown): unknown {
    if (!(error instanceof GitHubApiError) || error.kind !== 'rate-limited')
      return error;
    const retryAtMs =
      error instanceof GitHubRateLimitedError
        ? error.retryAt.getTime()
        : deps.now() + RATE_LIMIT_PAUSE_MS;
    pausedUntil.set(
      credential,
      Math.max(retryAtMs, pausedUntil.get(credential) ?? 0),
    );
    return rateLimited(retryAtMs);
  }

  function remember(key: string, entry: CacheEntry): void {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > MAX_ENTRIES) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }

  return {
    async read(userId, ref) {
      const { client, credentialKey } = await deps.openGitHub(userId);
      // Keyed by the credential too: a reconnection, even of the same
      // account, never sees what an earlier credential was allowed to read.
      const credential = `${String(userId)}:${credentialKey}`;
      const key = `${credential}:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${String(ref.number)}`;
      const cached = cache.get(key);
      if (cached && deps.now() - cached.atMs <= ttlMs(cached.status)) {
        remember(key, cached);
        return cached.status;
      }
      const paused = pausedUntil.get(credential);
      if (paused !== undefined) {
        if (paused > deps.now()) throw rateLimited(paused);
        pausedUntil.delete(credential);
      }
      let pending = inFlight.get(key);
      if (pending === undefined) {
        pending = readPullRequestStatus(client, {
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
        })
          .then((read): CacheEntry => {
            const atMs = deps.now();
            const entry = {
              status:
                read === null
                  ? null
                  : projectCloudPullRequestStatus(
                      read,
                      new Date(atMs).toISOString(),
                    ),
              atMs,
            };
            remember(key, entry);
            return entry;
          })
          .catch((error: unknown) => {
            throw pause(credential, error);
          })
          .finally(() => {
            inFlight.delete(key);
          });
        inFlight.set(key, pending);
      }
      return (await pending).status;
    },
  };
}

let defaultReader: CloudPullRequestStatusReader | undefined;

/** The process's shared reader over the owner's GitHub connection. */
export function cloudPullRequestStatusReader(): CloudPullRequestStatusReader {
  defaultReader ??= createCloudPullRequestStatusReader({
    openGitHub: async (userId) =>
      (await import('@/lib/github/user-client')).openGitHubUserClient(userId),
    now: Date.now,
  });
  return defaultReader;
}
