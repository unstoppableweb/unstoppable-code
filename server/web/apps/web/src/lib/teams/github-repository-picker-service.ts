import { assertNotPersonalOrganization } from './personal-organization';
// ---------------------------------------------------------------------------
// GitHub installation repository picker (CAN-2945).
//
// Organization admins choose repositories from the org's own GitHub App
// installation; the immutable GitHub repository id is what gets stored on a
// project definition (plan chapter 05). Pages are cached briefly per
// installation so a picker scrolling back and forth does not burn the App's
// rate limit, and every GitHub failure maps to a typed code the UI can explain.
// ---------------------------------------------------------------------------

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

/** How long a fetched page stays fresh for the picker. */
const REPOSITORY_PAGE_CACHE_TTL_MS = 60 * 1000;
export { GITHUB_REPOSITORY_QUERY_MAX_LENGTH } from './github-repository-picker-constants';

// The picker page contract is browser-safe and lives in
// `@canopy/protocol/settings`; it is structurally equal to the GitHub App
// client's `GitHubInstallationRepository` page.
export type { GitHubRepositoryPickerItem, GitHubRepositoryPickerPage };

export interface ListOrganizationGitHubRepositoriesOptions {
  cursor?: string;
  query?: string;
  /**
   * Skip the cached page and read GitHub again (the result is still cached).
   * The admin Repositories list asks for this right after "Refresh from
   * GitHub", which reads GitHub directly, so a repository it just seeded is
   * not missing from a page cached before it (CAN-3414).
   */
  fresh?: boolean;
}

interface CachedPage {
  expiresAtMs: number;
  page: GitHubInstallationRepositoryPage;
}

// Process-local page cache keyed by installation and page number. Like the
// installation-token cache this only helps long-lived processes, which is fine:
// a cold miss is one bounded GitHub call.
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

/** Client-visible copy for the picker's GitHub failures (docs/ux-writing.md). */
export const GITHUB_PICKER_ERROR_COPY = {
  badCursor: "Couldn't read the page cursor. Start from the first page.",
  unavailable: "Couldn't reach GitHub. Try again.",
  installationUnavailable:
    "Couldn't use the GitHub installation. Reconnect GitHub first.",
  rateLimited: 'GitHub rate limit reached. Try again in a minute.',
  notAdmin: 'Only organization owners and admins can pick repositories.',
} as const;

/**
 * Map a GitHub App client failure onto the typed TeamServiceError the picker
 * and the project-create revalidation both surface, so a GitHub outage never
 * masquerades as a repository that is missing from the installation.
 */
export function mapGitHubError(error: unknown): TeamServiceError {
  if (!isGitHubApiError(error)) {
    // Unconfigured App credentials or a network failure: nothing the admin
    // can fix from the picker.
    return new TeamServiceError(502, GITHUB_PICKER_ERROR_COPY.unavailable, {
      code: 'github-unavailable',
    });
  }
  // Rate limits first: GitHub reports primary and secondary limits as 403 as
  // well as 429, so the status alone would misread them as a broken
  // installation.
  if (error.rateLimited) {
    return new TeamServiceError(429, GITHUB_PICKER_ERROR_COPY.rateLimited, {
      code: 'github-rate-limited',
    });
  }
  if (error.status === 401 || error.status === 403 || error.status === 404) {
    // A suspended or deleted installation cannot mint or use a token; the
    // token endpoint answers 403 or 404 for it before any listing happens.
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

/** Upper bound on cached pages across installations (bounded memory). */
const REPOSITORY_PAGE_CACHE_MAX_ENTRIES = 200;

/**
 * Drop every expired page, then the oldest live pages beyond the bound. Called
 * on every write so the cache never grows past the bound regardless of which
 * keys are read.
 */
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

/**
 * List the repositories an organization admin may turn into projects. OWNER
 * and ADMIN only; the org must hold the teams capability and an ACTIVE GitHub
 * connection. `query` filters the returned page by full name.
 */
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
  // Trust boundary for `installationId`: only `completeGitHubConnect` writes
  // it, after verifying the signed connect state and nonce, the admin role,
  // that the id is a live, unsuspended installation of THIS App (App-JWT
  // lookup), that the connecting admin's own GitHub identity can access that
  // installation (user-token `GET /user/installations`), and, under a
  // per-installation lock, that no other organization already holds it. The
  // row is keyed by this organization, so the token minted below can only be
  // for the installation this organization connected.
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

/**
 * One picker page over an installation the caller already authorized (the
 * cached page loading and the full-name query filter of
 * {@link listOrganizationGitHubRepositories}). The code review approval
 * policy lists its repositories through it for both owners.
 */
export function listInstallationRepositoryPickerPage(
  installationId: number,
  options: ListOrganizationGitHubRepositoriesOptions,
): Promise<GitHubRepositoryPickerPage> {
  return pickerPage(installationId, parseCursor(options.cursor), options);
}
