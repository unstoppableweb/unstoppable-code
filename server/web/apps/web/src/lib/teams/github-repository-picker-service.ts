import { assertNotPersonalOrganization } from './personal-organization';

import {
  GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
  isGitHubApiError,
  listInstallationRepositories,
  type GitHubInstallationRepositoryPage,
} from '@/lib/github/app-client';
import type {
  GitHubRepositoryPickerItem,
  GitHubRepositoryPickerPage,
} from '@canopy/protocol/settings/organization-repositories';
import { requireActiveGitHubConnection } from './github-connection-service';
import { canEditOrg, TeamServiceError } from './team-permissions';
import { requireMembership } from './team-service';

const REPOSITORY_PAGE_CACHE_TTL_MS = 60 * 1000;
export { GITHUB_REPOSITORY_QUERY_MAX_LENGTH } from './github-repository-picker-constants';

export type { GitHubRepositoryPickerItem, GitHubRepositoryPickerPage };

export interface ListOrganizationGitHubRepositoriesOptions {
  cursor?: string;
  query?: string;
  fresh?: boolean;
}

interface CachedPage {
  expiresAtMs: number;
  page: GitHubInstallationRepositoryPage;
}

const pageCache = new Map<string, CachedPage>();

function cacheKey(installationId: number, page: number): string {
  return `${installationId}:${page}`;
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor === '') {
    return 1;
  }
  const page = /^\d{1,6}$/.test(cursor) ? Number.parseInt(cursor, 10) : 0;
  if (page <= 0) {
    throw new TeamServiceError(400, GITHUB_PICKER_ERROR_COPY.badCursor);
  }
  return page;
}

export const GITHUB_PICKER_ERROR_COPY = {
  badCursor: "Couldn't read the page cursor. Start from the first page.",
  unavailable: "Couldn't reach GitHub. Try again.",
  installationUnavailable:
    "Couldn't use the GitHub installation. Reconnect GitHub first.",
  rateLimited: 'GitHub rate limit reached. Try again in a minute.',
  notAdmin: 'Only organization owners and admins can pick repositories.',
} as const;

export function mapGitHubError(error: unknown): TeamServiceError {
  if (!isGitHubApiError(error)) {
    return new TeamServiceError(502, GITHUB_PICKER_ERROR_COPY.unavailable, {
      code: 'github-unavailable',
    });
  }
  if (error.rateLimited) {
    return new TeamServiceError(429, GITHUB_PICKER_ERROR_COPY.rateLimited, {
      code: 'github-rate-limited',
    });
  }
  if (error.status === 401 || error.status === 403 || error.status === 404) {
    return new TeamServiceError(
      409,
      GITHUB_PICKER_ERROR_COPY.installationUnavailable,
      { code: 'github-installation-unavailable' },
    );
  }
  return new TeamServiceError(502, GITHUB_PICKER_ERROR_COPY.unavailable, {
    code: 'github-unavailable',
  });
}

const REPOSITORY_PAGE_CACHE_MAX_ENTRIES = 200;

function pruneCache(now: number): void {
  for (const [key, entry] of pageCache) {
    if (entry.expiresAtMs <= now) pageCache.delete(key);
  }
  while (pageCache.size >= REPOSITORY_PAGE_CACHE_MAX_ENTRIES) {
    const oldest = pageCache.keys().next();
    if (oldest.done) break;
    pageCache.delete(oldest.value);
  }
}

async function loadPage(
  installationId: number,
  page: number,
  fresh = false,
): Promise<GitHubInstallationRepositoryPage> {
  const key = cacheKey(installationId, page);
  const cached = fresh ? undefined : pageCache.get(key);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.page;
  }
  let result: GitHubInstallationRepositoryPage;
  try {
    result = await listInstallationRepositories(installationId, {
      page,
      perPage: GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
    });
  } catch (error) {
    throw mapGitHubError(error);
  }
  const now = Date.now();
  pruneCache(now);
  pageCache.set(key, {
    expiresAtMs: now + REPOSITORY_PAGE_CACHE_TTL_MS,
    page: result,
  });
  return result;
}

export async function listOrganizationGitHubRepositories(
  user: { id: number },
  orgExternalId: string,
  options: ListOrganizationGitHubRepositoriesOptions,
): Promise<GitHubRepositoryPickerPage> {
  const page = parseCursor(options.cursor);
  const membership = await requireMembership(user.id, orgExternalId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(403, GITHUB_PICKER_ERROR_COPY.notAdmin);
  }
  const { installationId } = await requireActiveGitHubConnection(
    membership.orgId,
  );
  return pickerPage(installationId, page, options);
}

async function pickerPage(
  installationId: number,
  page: number,
  options: ListOrganizationGitHubRepositoriesOptions,
): Promise<GitHubRepositoryPickerPage> {
  const fetched = await loadPage(installationId, page, options.fresh === true);
  const needle = options.query?.trim().toLowerCase() ?? '';
  const repositories =
    needle === ''
      ? fetched.repositories
      : fetched.repositories.filter((repository) =>
          repository.fullName.toLowerCase().includes(needle),
        );
  return {
    repositories,
    repositorySelection: fetched.repositorySelection,
    nextCursor: fetched.nextPage === null ? null : String(fetched.nextPage),
  };
}

export function listInstallationRepositoryPickerPage(
  installationId: number,
  options: ListOrganizationGitHubRepositoriesOptions,
): Promise<GitHubRepositoryPickerPage> {
  return pickerPage(installationId, parseCursor(options.cursor), options);
}
