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
