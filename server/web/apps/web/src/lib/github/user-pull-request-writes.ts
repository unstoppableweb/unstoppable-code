// ---------------------------------------------------------------------------
// Pull request merges with a user token (REG-3025).
// Server-only. Validated wrappers over `GitHubUserClient` writes and the two
// reads a merge needs (allowed merge methods, a merge-queue rule).
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { GitHubApiError } from './app-client';
import { isGitHubOwnerLogin, isGitHubRepositoryName } from './repository-url';
import type { GitHubUserClient } from './user-client';

const FULL_SHA = /^[0-9a-f]{40}$/;

export type GitHubMergeMethod = 'merge' | 'squash' | 'rebase';

interface RepositoryRef {
  readonly owner: string;
  readonly repo: string;
}

function repoPath(ref: RepositoryRef): string {
  if (!isGitHubOwnerLogin(ref.owner) || !isGitHubRepositoryName(ref.repo)) {
    throw new TypeError('Invalid GitHub repository name');
  }
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
}

function parseWith<T>(schema: z.ZodType<T>, what: string) {
  return (body: unknown): T => {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new GitHubApiError(
        `GitHub ${what} response is unreadable`,
        200,
        false,
        'invalid-response',
      );
    }
    return parsed.data;
  };
}

const mergeSettingsSchema = z.object({
  allow_merge_commit: z.boolean().optional(),
  allow_squash_merge: z.boolean().optional(),
  allow_rebase_merge: z.boolean().optional(),
});

/** The repository's first allowed merge method, in the desktop's order. */
export async function getPreferredMergeMethod(
  client: GitHubUserClient,
  ref: RepositoryRef,
): Promise<GitHubMergeMethod> {
  const settings = await client.get(
    repoPath(ref),
    parseWith(mergeSettingsSchema, 'repository'),
  );
  if (settings.allow_merge_commit !== false) return 'merge';
  if (settings.allow_squash_merge !== false) return 'squash';
  return settings.allow_rebase_merge !== false ? 'rebase' : 'merge';
}

const rulesSchema = z.array(z.object({ type: z.string() }).passthrough());

/** Whether the branch's active rules require a merge queue. */
export async function branchRequiresMergeQueue(
  client: GitHubUserClient,
  ref: RepositoryRef & { readonly branch: string },
): Promise<boolean> {
  const rules = await client.get(
    `${repoPath(ref)}/rules/branches/${encodeURIComponent(ref.branch)}`,
    parseWith(rulesSchema, 'branch rules'),
  );
  return rules.some((rule) => rule.type === 'merge_queue');
}

const mergeResultSchema = z.object({ merged: z.boolean() }).passthrough();

/**
 * Merges the pull request only while its head is still `sha` (GitHub answers
 * 409 otherwise). Sent once; never retried.
 */
export async function mergePullRequest(
  client: GitHubUserClient,
  ref: RepositoryRef & {
    readonly number: number;
    readonly sha: string;
    readonly method: GitHubMergeMethod;
  },
): Promise<{ merged: boolean }> {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
    throw new TypeError('Invalid pull request number');
  }
  if (!FULL_SHA.test(ref.sha)) throw new TypeError('Expected a full SHA');
  const result = await client.send(
    'PUT',
    `${repoPath(ref)}/pulls/${ref.number}/merge`,
    { sha: ref.sha, merge_method: ref.method },
    parseWith(mergeResultSchema, 'merge'),
  );
  return { merged: result.merged };
}
