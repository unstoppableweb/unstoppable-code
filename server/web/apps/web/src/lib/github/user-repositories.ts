import { z } from 'zod';
import { GitHubApiError } from './app-client';
import { isGitHubOwnerLogin, isGitHubRepositoryName } from './repository-url';
import type { GitHubUserClient } from './user-client';

export type GitHubRepositoryAccess = 'none' | 'read' | 'write';

export interface GitHubRepositoryGrant {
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

export async function getUserCommitIdentity(
  client: GitHubUserClient,
): Promise<GitHubCommitIdentity> {
  const user = await client.get('/user', parseWith(userSchema, 'user'));
  return {
    name: user.login,
    email: `${user.id}+${user.login}@users.noreply.github.com`,
  };
}
