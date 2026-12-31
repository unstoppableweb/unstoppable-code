import {
  BRANCH_PR_LIMIT,
  readPullRequestActivity,
  type PullRequestActivityRow,
} from '@canopy/protocol/pull-requests';
import { mapWithConcurrency } from '../concurrency';

interface ListedPullRequest {
  readonly number: number;
  readonly html_url: string;
  readonly title: string;
  readonly state?: string;
}

export interface BranchPullRequests<T> {
  readonly current: T | undefined;
  readonly recent: readonly T[] | undefined;
}

export async function listBranchPullRequests<T extends ListedPullRequest>(
  list: (state: 'open' | 'all', limit: number) => Promise<readonly T[]>,
  includeActivity: boolean,
): Promise<BranchPullRequests<T>> {
  const recent = includeActivity
    ? await list('all', BRANCH_PR_LIMIT)
    : undefined;
  const open =
    recent?.find((item) => item.state === 'open') ??
    (!recent || recent.length === BRANCH_PR_LIMIT
      ? (await list('open', 1))[0]
      : undefined);
  return { current: open ?? (recent ?? (await list('all', 1)))[0], recent };
}

export async function readRelatedPullRequests<T extends ListedPullRequest>(
  { current, recent }: BranchPullRequests<T>,
  ports: {
    stateOf(item: T): PullRequestActivityRow['state'];
    readSize(
      number: number,
    ): Promise<{ additions?: unknown; deletions?: unknown }>;
  },
): Promise<PullRequestActivityRow[] | undefined> {
  if (!current || !recent || recent.length < 2) return undefined;
  const others = recent
    .filter((item) => item.number !== current.number)
    .slice(0, BRANCH_PR_LIMIT - 1);
  const relatedPullRequests = await mapWithConcurrency(
    others,
    2,
    async (item) => {
      const size = await ports.readSize(item.number).catch(() => null);
      return {
        prNumber: item.number,
        prUrl: item.html_url,
        title: item.title,
        state: ports.stateOf(item),
        additions: size?.additions,
        deletions: size?.deletions,
      };
    },
  );
  return readPullRequestActivity({ relatedPullRequests }, current.number)
    .relatedPullRequests;
}

export function withRelatedPullRequests<
  S extends { relatedPullRequests?: PullRequestActivityRow[] },
  D extends { status: S | null },
>(data: D, relatedPullRequests: PullRequestActivityRow[] | undefined): D {
  const { status } = data;
  return status && (status.relatedPullRequests || relatedPullRequests)
    ? { ...data, status: { ...status, relatedPullRequests } }
    : data;
}
