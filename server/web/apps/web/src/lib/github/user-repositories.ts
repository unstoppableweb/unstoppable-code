// ---------------------------------------------------------------------------
// Repository access and identity with a user token (REG-3025). Server-only.
//
// Before Core pushes or pulls with its installation token, Web checks that
// the USER may do the same on GitHub: Core's token could push for a user who
// only reads. The commit author is the user's GitHub identity, with GitHub's
// noreply address, so the commit is linked to the account without exposing a
// private email.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { GitHubApiError } from './app-client';
import { isGitHubOwnerLogin, isGitHubRepositoryName } from './repository-url';
import type { GitHubUserClient } from './user-client';

export type GitHubRepositoryAccess = 'none' | 'read' | 'write';

/** The repository GitHub answers at a name, and the user's access to it. */
export interface GitHubRepositoryGrant {
  /** GitHub's repository id; null when nothing answers there. */
  readonly id: string | null;
  readonly access: GitHubRepositoryAccess;
}

const NO_GRANT: GitHubRepositoryGrant = { id: null, access: 'none' };

const repositorySchema = z.object({
  id: z.number().int().positive(),
  permissions: z
    .object({
      admin: z.boolean().optional(),
      maintain: z.boolean().optional(),
      push: z.boolean().optional(),
      pull: z.boolean().optional(),
    })
    .optional(),
});

const userSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1).max(39),
});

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

/**
 * The repository at `owner/repo` and the user's own access to it. A 404 (no
 * access) or a redirect (renamed away; never followed) is no grant: the name
 * may now belong to another repository, so callers compare `id`.
 */
export async function getUserRepositoryAccess(
  client: GitHubUserClient,
  ref: { readonly owner: string; readonly repo: string },
): Promise<GitHubRepositoryGrant> {
  if (!isGitHubOwnerLogin(ref.owner) || !isGitHubRepositoryName(ref.repo)) {
    return NO_GRANT;
  }
  let repository: z.infer<typeof repositorySchema>;
  try {
    repository = await client.get(
      `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`,
      parseWith(repositorySchema, 'repository'),
    );
  } catch (error) {
    if (
      error instanceof GitHubApiError &&
      (error.kind === 'not-found' ||
        (error.status >= 300 && error.status < 400))
    ) {
      return NO_GRANT;
    }
    throw error;
  }
  const permissions = repository.permissions;
  const id = String(repository.id);
  if (
    permissions?.push === true ||
    permissions?.maintain === true ||
    permissions?.admin === true
  ) {
    return { id, access: 'write' };
  }
  return { id, access: permissions?.pull === true ? 'read' : 'none' };
}

export interface GitHubCommitIdentity {
  readonly name: string;
  readonly email: string;
}

/** The authenticated user as a commit author, with GitHub's noreply email. */
export async function getUserCommitIdentity(
  client: GitHubUserClient,
): Promise<GitHubCommitIdentity> {
  const user = await client.get('/user', parseWith(userSchema, 'user'));
  return {
    name: user.login,
    email: `${user.id}+${user.login}@users.noreply.github.com`,
  };
}
