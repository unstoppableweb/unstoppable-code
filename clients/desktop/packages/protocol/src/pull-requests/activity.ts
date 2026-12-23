import { z } from 'zod';

// One primary PR owns checks, merges and hooks. The remaining rows are
// read-only links for the same repository and head branch.
export const BRANCH_PR_LIMIT = 5;

export const PullRequestActivityRowSchema = z
  .strictObject({
    prNumber: z.number().int().positive(),
    prUrl: z.string().max(8192).url(),
    title: z.string().max(1024),
    state: z.enum(['open', 'draft', 'merged', 'closed']),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
  })
  .refine(({ prUrl, prNumber }) => {
    const url = URL.parse(prUrl);
    return (
      url?.protocol === 'https:' &&
      url.host === 'github.com' &&
      !url.username &&
      !url.password &&
      new RegExp('^/[^/]+/[^/]+/pull/' + prNumber + '/?$').test(url.pathname)
    );
  });

export type PullRequestActivityRow = z.infer<
  typeof PullRequestActivityRowSchema
>;

export interface PullRequestActivity {
  additions?: number;
  deletions?: number;
  relatedPullRequests?: PullRequestActivityRow[];
}

/** Ignore unknown counts and malformed or repeated rows from older peers. */
export function readPullRequestActivity(
  value: {
    additions?: unknown;
    deletions?: unknown;
    relatedPullRequests?: unknown;
  },
  primary?: number | null,
): PullRequestActivity {
  const { additions, deletions, relatedPullRequests } = value;
  const activity: PullRequestActivity = {};
  if (
    typeof additions === 'number' &&
    Number.isSafeInteger(additions) &&
    additions >= 0
  )
    activity.additions = additions;
  if (
    typeof deletions === 'number' &&
    Number.isSafeInteger(deletions) &&
    deletions >= 0
  )
    activity.deletions = deletions;
  if (Array.isArray(relatedPullRequests)) {
    const rows: PullRequestActivityRow[] = [];
    for (const raw of relatedPullRequests.slice(0, BRANCH_PR_LIMIT)) {
      const row = PullRequestActivityRowSchema.safeParse(raw);
      if (
        !row.success ||
        row.data.prNumber === primary ||
        rows.some((r) => r.prNumber === row.data.prNumber)
      )
        continue;
      rows.push(row.data);
      if (rows.length === BRANCH_PR_LIMIT - 1) break;
    }
    if (rows.length) activity.relatedPullRequests = rows;
  }
  return activity;
}

export function countActivityPullRequests(
  repos: readonly { status?: PullRequestActivity | null }[],
): number {
  return repos.reduce(
    (total, repo) =>
      total +
      (repo.status ? 1 + (repo.status.relatedPullRequests?.length ?? 0) : 0),
    0,
  );
}
