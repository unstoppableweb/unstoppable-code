import type { PrPollerDependentBaseBranchUpdate } from './pr-poller-advance';

interface StoredPullRequestStatus {
  readonly repos: readonly {
    readonly status: { readonly state?: string } | null;
  }[];
}

export interface PullRequestStatusRow {
  status?: unknown;
  lastKnownPrStatus?: unknown;
}

export interface MergedBaseRow {
  uuid: string;
  trackedBaseBranch?: unknown;
  trackedRepoBaseBranches?: unknown;
  branchGroupingParentWorktreeId?: unknown;
}

export interface MergedBaseRetarget {
  readonly repoIds: ReadonlyArray<string | null>;
  readonly mergedBranchName: string;
  readonly mergedIntoBranchName: string;
  readonly mergedWorktreeId?: string;
}

export type MergedBaseRetargetUpdate = Omit<
  PrPollerDependentBaseBranchUpdate,
  'projectId'
>;

export const PULL_REQUEST_ROW_FIELDS: ReadonlySet<string> = new Set([
  'status',
  'lastKnownPrStatus',
  'trackedBaseBranch',
  'trackedRepoBaseBranches',
  'branchGroupingParentWorktreeId',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function repositoriesOf(status: unknown): unknown {
  return isRecord(status) ? (status.repos ?? null) : null;
}

export function areEquivalentPrStatuses(
  stored: unknown,
  status: StoredPullRequestStatus | null,
): boolean {
  if (stored === undefined) return false;
  return (
    JSON.stringify(repositoriesOf(stored)) ===
    JSON.stringify(status?.repos ?? null)
  );
}

export function applyPullRequestStatus<Row extends object>(
  current: Row & PullRequestStatusRow,
  status: StoredPullRequestStatus | null,
  partial = false,
): Row {
  const known = status?.repos.filter((repo) => repo.status !== null) ?? [];
  const allMerged =
    !partial &&
    known.length > 0 &&
    known.every((repo) => repo.status?.state === 'merged');
  const hasOpen = known.some(
    (repo) => repo.status?.state === 'open' || repo.status?.state === 'draft',
  );
  const nextStatus = allMerged ? 'done' : hasOpen ? undefined : current.status;
  if (
    areEquivalentPrStatuses(current.lastKnownPrStatus, status) &&
    current.status === nextStatus
  )
    return current;
  if (nextStatus)
    return { ...current, lastKnownPrStatus: status, status: nextStatus };
  const next: Row & PullRequestStatusRow = {
    ...current,
    lastKnownPrStatus: status,
  };
  delete next.status;
  return next;
}

function trackedBaseOf(
  row: MergedBaseRow,
  repoId: string | null,
): string | undefined {
  const bases = row.trackedRepoBaseBranches;
  const base =
    repoId === null
      ? row.trackedBaseBranch
      : isRecord(bases)
        ? bases[repoId]
        : undefined;
  return typeof base === 'string' ? base : undefined;
}

function withTrackedBase<Row extends MergedBaseRow>(
  row: Row,
  repoId: string | null,
  branchName: string,
): Row {
  if (repoId === null) return { ...row, trackedBaseBranch: branchName };
  const bases = row.trackedRepoBaseBranches;
  return {
    ...row,
    trackedRepoBaseBranches: {
      ...(isRecord(bases) ? bases : {}),
      [repoId]: branchName,
    },
  };
}

export function planMergedBaseRetarget<Row extends MergedBaseRow>(
  rows: readonly Row[],
  retarget: MergedBaseRetarget,
): { rows: Row[]; updates: MergedBaseRetargetUpdate[] } {
  const { repoIds, mergedBranchName, mergedIntoBranchName, mergedWorktreeId } =
    retarget;
  const updates: MergedBaseRetargetUpdate[] = [];
  const next = rows.map((row) => {
    if (row.uuid === mergedWorktreeId) return row;
    let changed = row;
    for (const repoId of repoIds) {
      if (trackedBaseOf(changed, repoId) !== mergedBranchName) continue;
      updates.push({
        worktreeId: row.uuid,
        ...(repoId !== null ? { repoId } : {}),
        previousBaseBranch: mergedBranchName,
        nextBaseBranch: mergedIntoBranchName,
        ...(mergedWorktreeId
          ? { branchGroupingParentWorktreeId: mergedWorktreeId }
          : {}),
      });
      changed = withTrackedBase(changed, repoId, mergedIntoBranchName);
      if (mergedWorktreeId)
        changed = {
          ...changed,
          branchGroupingParentWorktreeId: mergedWorktreeId,
        };
    }
    return changed;
  });
  return { rows: next, updates };
}
