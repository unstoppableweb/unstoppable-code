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
  listRepositories(
    userId: number,
    input: GitHubCloudRepositoryListingInput,
  ): Promise<GitHubCloudRepositoryPageDto>;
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

function matches(repository: GitHubUserRepository, needle: string): boolean {
  return needle === '' || repository.fullName.toLowerCase().includes(needle);
}

interface ScanResult {
  readonly repositories: readonly GitHubCloudRepositoryDto[];
  readonly repositorySelection: 'all' | 'selected' | null;
  readonly totalCount: number;
  readonly unscanned: number | null;
}

export function createGitHubCloudRepositoryListingService(
  deps: GitHubCloudRepositoryListingDependencies,
): GitHubCloudRepositoryListingService {
  const { github, connection } = deps;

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

export function listGitHubCloudRepositories(
  userId: number,
  input: GitHubCloudRepositoryListingInput,
): Promise<GitHubCloudRepositoryPageDto> {
  return service().listRepositories(userId, input);
}

export function getGitHubCloudRepositoryCreationCapability(
  userId: number,
  installationId: string,
): Promise<GitHubRepositoryCreationCapabilityDto> {
  return service().getCreationCapability(userId, installationId);
}
