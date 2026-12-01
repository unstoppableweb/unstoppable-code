// ---------------------------------------------------------------------------
// Repository listing and Create new capability for cloud projects (REG-3021).
// Server-only.
//
// Both answers use the signed-in user's own GitHub token through REG-3020's
// gates: `requireGitHubCloudAccess` (consent, token, identity, generation),
// then `requireGitHubCloudTarget` for the installation at that generation
// before any GitHub call, and again before any data is returned, so a
// Disconnect, account switch or sync that happened meanwhile answers its
// typed error instead of stale data. Nothing is cached: every request reads
// GitHub again.
//
// Listing pages are local filtering over the installation's own pages (see
// `cloud-repository-listing-contracts.ts`). Capability is evaluated from
// fresh `GET /user/installations` evidence with A3's evaluator; no permission
// is stored.
//
// GitHub failures are typed: 401 is reported to `markGitHubCloudNeedsReauth`
// with the generation the token belonged to and answers needs-reauth; a rate
// limit stays rate-limited; an ordinary 403/404 means the installation is not
// visible to this user; anything else is GitHub being unavailable. No token
// or provider text reaches an error or a log line.
// ---------------------------------------------------------------------------

import {
  evaluateRepositoryCreationCapability,
  GitHubApiError,
  listUserInstallationRepositories,
  listUserInstallations,
  type GitHubUserInstallation,
  type GitHubUserInstallationRepositoryPage,
  type GitHubUserRepository,
} from './app-client';
import {
  markGitHubCloudNeedsReauth,
  requireGitHubCloudAccess,
  requireGitHubCloudTarget,
  type GitHubCloudAccess,
  type GitHubCloudConnectionService,
} from './cloud-connection';
import type { GitHubRepositoryCreationCapabilityDto } from './cloud-connection-contracts';
import { GitHubCloudConnectionError } from './cloud-connection-errors';
import {
  GITHUB_CLOUD_REPOSITORY_MAX_CURSOR,
  GITHUB_CLOUD_REPOSITORY_PAGE_SIZE,
  GITHUB_CLOUD_REPOSITORY_SCAN_MAX_PAGES,
  type GitHubCloudRepositoryDto,
  type GitHubCloudRepositoryListingInput,
  type GitHubCloudRepositoryPageDto,
} from './cloud-repository-listing-contracts';
import { loggerFor } from '@/lib/logger';

export interface GitHubCloudRepositoryListingDependencies {
  readonly github: {
    listInstallationRepositories(
      token: string,
      installationId: string,
      options: { readonly page: number; readonly perPage: number },
    ): Promise<GitHubUserInstallationRepositoryPage>;
    listInstallations(
      token: string,
    ): Promise<readonly GitHubUserInstallation[]>;
  };
  readonly connection: Pick<
    GitHubCloudConnectionService,
    | 'requireGitHubCloudAccess'
    | 'requireGitHubCloudTarget'
    | 'markGitHubCloudNeedsReauth'
  >;
  readonly now: () => Date;
}

export interface GitHubCloudRepositoryListingService {
  /** One page of the installation's repositories the user's token can see. */
  listRepositories(
    userId: number,
    input: GitHubCloudRepositoryListingInput,
  ): Promise<GitHubCloudRepositoryPageDto>;
  /** Whether Create new may run under this installation, right now. */
  getCreationCapability(
    userId: number,
    installationId: string,
  ): Promise<GitHubRepositoryCreationCapabilityDto>;
}

const log = (): ReturnType<typeof loggerFor> =>
  loggerFor('github-cloud-repository-listing');

function fail(code: GitHubCloudConnectionError['code']): never {
  throw new GitHubCloudConnectionError(code);
}

function toRepositoryDto(
  repository: GitHubUserRepository,
): GitHubCloudRepositoryDto {
  return {
    providerRepoId: repository.id,
    ownerLogin: repository.owner.login,
    ownerType: repository.owner.type,
    name: repository.name,
    fullName: repository.fullName,
    private: repository.private,
    visibility: repository.visibility,
    archived: repository.archived,
    permission: repository.permission,
    description: repository.description,
    defaultBranch: repository.defaultBranch,
    updatedAt: repository.updatedAt,
  };
}

/** Local search: the full name contains the trimmed, lower-cased query. */
function matches(repository: GitHubUserRepository, needle: string): boolean {
  return needle === '' || repository.fullName.toLowerCase().includes(needle);
}

interface ScanResult {
  readonly repositories: readonly GitHubCloudRepositoryDto[];
  readonly repositorySelection: 'all' | 'selected' | null;
  readonly totalCount: number;
  /** The first page not scanned, or null when upstream is exhausted. */
  readonly unscanned: number | null;
}

export function createGitHubCloudRepositoryListingService(
  deps: GitHubCloudRepositoryListingDependencies,
): GitHubCloudRepositoryListingService {
  const { github, connection } = deps;

  /** Access and the installation's current target, before any GitHub call. */
  async function authorize(
    userId: number,
    installationId: string,
  ): Promise<GitHubCloudAccess> {
    const access = await connection.requireGitHubCloudAccess(userId);
    await connection.requireGitHubCloudTarget(
      userId,
      installationId,
      access.generation,
    );
    return access;
  }

  /** The same target at the same generation, before any data leaves. */
  async function recheck(
    userId: number,
    installationId: string,
    access: GitHubCloudAccess,
  ): Promise<void> {
    await connection.requireGitHubCloudTarget(
      userId,
      installationId,
      access.generation,
    );
  }

  async function reportReauth(
    userId: number,
    access: GitHubCloudAccess,
  ): Promise<void> {
    try {
      await connection.markGitHubCloudNeedsReauth(
        userId,
        access.generation,
        'github-401',
      );
    } catch (error) {
      log().warn('github cloud reauth report failed', {
        errorName: error instanceof Error ? error.name : 'NonError',
      });
    }
  }

  /** One user-token GitHub call, its failures typed by kind. */
  async function call<T>(
    userId: number,
    access: GitHubCloudAccess,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      switch (error.kind) {
        case 'unauthorized':
          await reportReauth(userId, access);
          return fail('github-cloud-needs-reauth');
        case 'rate-limited':
          return fail('github-rate-limited');
        case 'forbidden':
        case 'not-found':
          return fail('github-cloud-installation-not-visible');
        default:
          return fail('github-unavailable');
      }
    }
  }

  async function scan(
    userId: number,
    access: GitHubCloudAccess,
    input: GitHubCloudRepositoryListingInput,
  ): Promise<ScanResult> {
    const needle = input.query.trim().toLowerCase();
    const budget = needle === '' ? 1 : GITHUB_CLOUD_REPOSITORY_SCAN_MAX_PAGES;
    const seen = new Set<string>();
    const repositories: GitHubCloudRepositoryDto[] = [];
    let repositorySelection: ScanResult['repositorySelection'] = null;
    let totalCount = 0;
    let page: number | null = input.cursor;
    for (
      let scanned = 0;
      page !== null &&
      scanned < budget &&
      page <= GITHUB_CLOUD_REPOSITORY_MAX_CURSOR;
      scanned += 1
    ) {
      const current: number = page;
      const result = await call(userId, access, () =>
        github.listInstallationRepositories(
          access.accessToken,
          input.installationId,
          { page: current, perPage: GITHUB_CLOUD_REPOSITORY_PAGE_SIZE },
        ),
      );
      repositorySelection = result.repositorySelection;
      totalCount = result.totalCount;
      for (const repository of result.repositories) {
        if (seen.has(repository.id) || !matches(repository, needle)) continue;
        seen.add(repository.id);
        repositories.push(toRepositoryDto(repository));
      }
      page = result.nextPage;
    }
    return { repositories, repositorySelection, totalCount, unscanned: page };
  }

  return {
    async listRepositories(userId, input) {
      const access = await authorize(userId, input.installationId);
      const result = await scan(userId, access, input);
      await recheck(userId, input.installationId, access);
      const { unscanned } = result;
      return {
        installationId: input.installationId,
        repositories: result.repositories,
        repositorySelection: result.repositorySelection,
        totalCount: result.totalCount,
        nextCursor:
          unscanned !== null && unscanned <= GITHUB_CLOUD_REPOSITORY_MAX_CURSOR
            ? unscanned
            : null,
        searchIncomplete: unscanned !== null,
      };
    },

    async getCreationCapability(userId, installationId) {
      const access = await authorize(userId, installationId);
      const installations = await call(userId, access, () =>
        github.listInstallations(access.accessToken),
      );
      const installation = installations.find(
        (candidate) => candidate.id === installationId,
      );
      if (installation === undefined) {
        return fail('github-cloud-installation-not-visible');
      }
      const state = evaluateRepositoryCreationCapability(
        installation,
        access.githubAccountId,
      );
      await recheck(userId, installationId, access);
      return { installationId, state, checkedAt: deps.now().toISOString() };
    },
  };
}

// ---------------------------------------------------------------------------
// Default wiring and module-level entry points
// ---------------------------------------------------------------------------

let defaultService: GitHubCloudRepositoryListingService | null = null;

function service(): GitHubCloudRepositoryListingService {
  defaultService ??= createGitHubCloudRepositoryListingService({
    github: {
      listInstallationRepositories: listUserInstallationRepositories,
      listInstallations: listUserInstallations,
    },
    connection: {
      requireGitHubCloudAccess,
      requireGitHubCloudTarget,
      markGitHubCloudNeedsReauth,
    },
    now: () => new Date(),
  });
  return defaultService;
}

/** See `GitHubCloudRepositoryListingService.listRepositories`. */
export function listGitHubCloudRepositories(
  userId: number,
  input: GitHubCloudRepositoryListingInput,
): Promise<GitHubCloudRepositoryPageDto> {
  return service().listRepositories(userId, input);
}

/**
 * Whether the signed-in user can Create new under `installationId`: fresh
 * user-token installation evidence, the current consent, target and
 * generation, then A3's evaluator (all repositories, the creation grant,
 * suspension, personal-owner match). The same evaluator gates A7's POST.
 */
export function getGitHubCloudRepositoryCreationCapability(
  userId: number,
  installationId: string,
): Promise<GitHubRepositoryCreationCapabilityDto> {
  return service().getCreationCapability(userId, installationId);
}
