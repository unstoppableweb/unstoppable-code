import {
  type PrCheckStatusValue,
  type PrReviewStatusValue,
  type PrStateValue,
  type TelemetryPullRequestPayload,
} from '@canopy/protocol/telemetry';

export const PR_RECONCILIATION_LOOKBACK_DAYS = 90;

export const PR_RECONCILIATION_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const PR_RECONCILIATION_STARTUP_DELAY_MS = 60 * 1000;

export interface ReconcilableRepo {
  projectId: string;
  repoId: string;
  repoName: string;
  owner: string;
  repo: string;
  dedupeByPrNumberOnly: boolean;
  ownedPrNumbers: ReadonlySet<number>;
  liveBranches: ReadonlySet<string>;
  unresolvedLiveBranches: ReadonlySet<string>;
}

export interface PullRequestRecord {
  prNumber: number;
  title: string;
  prUrl: string;
  state: PrStateValue;
  openedAt: string;
  prUpdatedAt?: string;
  lastCheckedAt?: string;
  mergedAt?: string;
  headRefName?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commentCount?: number;
  checkStatus?: PrCheckStatusValue;
  reviewStatus?: PrReviewStatusValue;
}

export interface PrReconciliationDeps {
  listRepos: () => Promise<ReconcilableRepo[]>;
  listPullRequestsByViewer: (
    repo: ReconcilableRepo,
    since: Date,
  ) => Promise<PullRequestRecord[]>;
  getSyncedPrKeys: (projectId: string) => Promise<ReadonlySet<string>>;
  getSyncedPrUrls: () => Promise<ReadonlySet<string>>;
  getSyncedPrStates: () => Promise<ReadonlyMap<string, PrStateValue>>;
  enqueue: (
    projectId: string,
    payloads: TelemetryPullRequestPayload[],
  ) => Promise<ReadonlySet<string>>;
  enqueueStateUpdates: (
    projectId: string,
    payloads: TelemetryPullRequestPayload[],
  ) => Promise<ReadonlySet<string>>;
  now?: () => number;
  onLog?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface PrReconciliationResult {
  reposSwept: number;
  prsSeen: number;
  reposFailed: number;
  prsLeftToPoller: number;
  prsStateUpdated: number;
}

function prStateRank(state: PrStateValue | undefined): number {
  switch (state) {
    case 'merged':
      return 3;
    case 'closed':
      return 2;
    case 'open':
    case 'draft':
      return 1;
    default:
      return 0;
  }
}

export function prStateIsBehind(
  recorded: PrStateValue | undefined,
  next: PrStateValue,
): boolean {
  return prStateRank(next) > prStateRank(recorded);
}

function needsStateUpdate(
  githubState: PrStateValue,
  recorded: PrStateValue | undefined,
): boolean {
  if (githubState !== 'merged' && githubState !== 'closed') {
    return false;
  }
  return prStateIsBehind(recorded, githubState);
}

function ownsPullRequest(
  repo: ReconcilableRepo,
  record: PullRequestRecord,
  recorded: boolean,
): boolean {
  if (recorded && repo.ownedPrNumbers.has(record.prNumber)) {
    return true;
  }
  if (record.headRefName === undefined) {
    return true;
  }
  if (
    !recorded &&
    (record.state === 'open' || record.state === 'draft') &&
    repo.liveBranches.has(record.headRefName)
  ) {
    return true;
  }
  return repo.unresolvedLiveBranches.has(record.headRefName);
}

export function pullRequestKey(repoId: string, prNumber: number): string {
  return `${repoId}#${prNumber}`;
}

function prNumbersIn(keys: ReadonlySet<string>): ReadonlySet<number> {
  const numbers = new Set<number>();
  for (const key of Array.from(keys)) {
    const parsed = Number(key.slice(key.lastIndexOf('#') + 1));
    if (Number.isInteger(parsed)) {
      numbers.add(parsed);
    }
  }
  return numbers;
}

export function toPullRequestPayload(
  repo: ReconcilableRepo,
  record: PullRequestRecord,
): TelemetryPullRequestPayload {
  const payload: TelemetryPullRequestPayload = {
    repoId: repo.repoId,
    repoName: repo.repoName,
    prNumber: record.prNumber,
    prUrl: record.prUrl,
    title: record.title,
    state: record.state,
    checkStatus: record.checkStatus ?? 'none',
    reviewStatus: record.reviewStatus ?? 'none',
    hasConflicts: false,
    commentCount: record.commentCount ?? 0,
    openedAt: record.openedAt,
  };
  if (record.mergedAt !== undefined) payload.mergedAt = record.mergedAt;
  if (record.prUpdatedAt !== undefined) {
    payload.prUpdatedAt = record.prUpdatedAt;
  }
  if (record.lastCheckedAt !== undefined) {
    payload.lastCheckedAt = record.lastCheckedAt;
  }
  if (record.additions !== undefined) payload.additions = record.additions;
  if (record.deletions !== undefined) payload.deletions = record.deletions;
  if (record.changedFiles !== undefined) {
    payload.changedFiles = record.changedFiles;
  }
  return payload;
}

interface EnqueueCandidate {
  projectId: string;
  payload: TelemetryPullRequestPayload;
}

function addCandidate(
  candidatesByUrl: Map<string, EnqueueCandidate[]>,
  projectId: string,
  payload: TelemetryPullRequestPayload,
): void {
  const candidates = candidatesByUrl.get(payload.prUrl) ?? [];
  if (!candidates.some((c) => c.projectId === projectId)) {
    candidates.push({ projectId, payload });
  }
  candidatesByUrl.set(payload.prUrl, candidates);
}

async function enqueueWithFallback(
  candidatesByUrl: ReadonlyMap<string, readonly EnqueueCandidate[]>,
  enqueue: (
    projectId: string,
    payloads: TelemetryPullRequestPayload[],
  ) => Promise<ReadonlySet<string>>,
  onFailure: (projectId: string, error: unknown) => void,
): Promise<ReadonlySet<string>> {
  const queued = new Set<string>();
  for (let round = 0; ; round += 1) {
    const byProject = new Map<string, TelemetryPullRequestPayload[]>();
    for (const [prUrl, candidates] of Array.from(candidatesByUrl)) {
      const candidate = candidates[round];
      if (queued.has(prUrl) || candidate === undefined) {
        continue;
      }
      const payloads = byProject.get(candidate.projectId) ?? [];
      payloads.push(candidate.payload);
      byProject.set(candidate.projectId, payloads);
    }
    if (byProject.size === 0) {
      return queued;
    }
    for (const [projectId, payloads] of Array.from(byProject)) {
      try {
        const accepted = await enqueue(projectId, payloads);
        for (const payload of payloads) {
          if (accepted.has(payload.prUrl)) {
            queued.add(payload.prUrl);
          }
        }
      } catch (error) {
        onFailure(projectId, error);
      }
    }
  }
}

export async function reconcilePullRequests(
  deps: PrReconciliationDeps,
): Promise<PrReconciliationResult> {
  const now = deps.now?.() ?? Date.now();
  const since = new Date(
    now - PR_RECONCILIATION_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
  );

  const repos = await deps.listRepos();
  const syncedPrUrls = await deps.getSyncedPrUrls();
  const syncedPrStates = await deps.getSyncedPrStates();
  const result: PrReconciliationResult = {
    reposSwept: 0,
    prsSeen: 0,
    reposFailed: 0,
    prsLeftToPoller: 0,
    prsStateUpdated: 0,
  };

  const syncedByProject = new Map<string, ReadonlySet<string>>();
  const recoveryCandidates = new Map<string, EnqueueCandidate[]>();
  const updateCandidates = new Map<string, EnqueueCandidate[]>();
  const candidateKeysByProject = new Map<string, Set<string>>();

  for (const repo of repos) {
    try {
      let synced = syncedByProject.get(repo.projectId);
      if (!synced) {
        synced = await deps.getSyncedPrKeys(repo.projectId);
        syncedByProject.set(repo.projectId, synced);
      }

      const records = await deps.listPullRequestsByViewer(repo, since);
      result.reposSwept += 1;
      result.prsSeen += records.length;

      const alreadyPending =
        candidateKeysByProject.get(repo.projectId) ?? new Set<string>();
      candidateKeysByProject.set(repo.projectId, alreadyPending);
      const syncedNumbers = repo.dedupeByPrNumberOnly
        ? prNumbersIn(synced)
        : null;

      for (const record of records) {
        const key = pullRequestKey(repo.repoId, record.prNumber);
        const seen =
          syncedPrUrls.has(record.prUrl) ||
          synced.has(key) ||
          alreadyPending.has(key) ||
          (syncedNumbers?.has(record.prNumber) ?? false);
        if (ownsPullRequest(repo, record, seen)) {
          result.prsLeftToPoller += 1;
          continue;
        }
        if (seen) {
          const payload = toPullRequestPayload(repo, record);
          if (
            needsStateUpdate(payload.state, syncedPrStates.get(record.prUrl))
          ) {
            addCandidate(updateCandidates, repo.projectId, payload);
          }
          continue;
        }
        addCandidate(
          recoveryCandidates,
          repo.projectId,
          toPullRequestPayload(repo, record),
        );
        alreadyPending.add(key);
      }
    } catch (error) {
      result.reposFailed += 1;
      deps.onLog?.('PR reconciliation: repo sweep failed', {
        projectId: repo.projectId,
        repo: `${repo.owner}/${repo.repo}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const recovered = await enqueueWithFallback(
    recoveryCandidates,
    (projectId, payloads) => deps.enqueue(projectId, payloads),
    (projectId, error) => {
      result.reposFailed += 1;
      deps.onLog?.('PR reconciliation: enqueue failed', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  if (recovered.size > 0) {
    deps.onLog?.('PR reconciliation: recovered PRs', {
      count: recovered.size,
    });
  }

  for (const prUrl of Array.from(recovered)) {
    updateCandidates.delete(prUrl);
  }
  const updated = await enqueueWithFallback(
    updateCandidates,
    (projectId, payloads) => deps.enqueueStateUpdates(projectId, payloads),
    (projectId, error) => {
      result.reposFailed += 1;
      deps.onLog?.('PR reconciliation: state update enqueue failed', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
  result.prsStateUpdated = updated.size;
  if (result.prsStateUpdated > 0) {
    deps.onLog?.('PR reconciliation: re-sent newer PR states', {
      count: result.prsStateUpdated,
    });
  }

  return result;
}
