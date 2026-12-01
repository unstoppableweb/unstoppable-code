import {
  fetchPullRequestSource,
  GitHubApiError,
  GitHubInstallationTokenError,
  type GitHubPullRequestSource,
} from '@/lib/github/app-client';
import { resolveCloudProjectRepository } from '@/lib/cloud/cloud-project-repository';
import {
  CloudPullRequestSourceError,
  resolveCloudPullRequestSource,
} from '@/lib/cloud/cloud-pull-request-source';

jest.mock('@/lib/github/app-client', () => ({
  ...jest.requireActual<typeof import('@/lib/github/app-client')>(
    '@/lib/github/app-client',
  ),
  fetchPullRequestSource: jest.fn(),
}));
jest.mock('@/lib/cloud/cloud-project-repository', () => ({
  resolveCloudProjectRepository: jest.fn(),
}));

const readRepository = jest.mocked(resolveCloudProjectRepository);
const readSource = jest.mocked(fetchPullRequestSource);
const input = {
  userId: 12,
  workspaceExternalId: 'c47882c7-e354-49f7-9aae-0b099f50bbfb',
  number: 42,
};
const repository = {
  repositoryExternalId: '8fd14c70-5b9f-45d8-ab8c-c18c2c81728a',
  ownerLogin: 'original-owner',
  repoName: 'project',
  providerRepoId: '123',
  defaultBranch: 'main',
  installationId: 314,
};

function source(
  overrides: Partial<GitHubPullRequestSource> = {},
): GitHubPullRequestSource {
  return {
    number: 42,
    title: 'Update the project',
    state: 'open',
    merged: false,
    draft: false,
    headRef: 'feature/pr-source',
    headSha: 'd'.repeat(40),
    headRepoId: '123',
    baseRef: 'release',
    updatedAt: '2026-11-04T20:00:00Z',
    htmlUrl: 'https://github.com/original-owner/project/pull/42',
    ...overrides,
  };
}

beforeEach((): void => {
  readRepository.mockResolvedValue(repository);
  readSource.mockResolvedValue(source());
});

describe('resolveCloudPullRequestSource', (): void => {
  it('returns the source of a same-repository PR using the project installation', async (): Promise<void> => {
    await expect(resolveCloudPullRequestSource(input)).resolves.toEqual({
      number: 42,
      headBranch: 'feature/pr-source',
      headSha: 'd'.repeat(40),
      baseBranch: 'release',
      title: 'Update the project',
    });
    expect(readRepository).toHaveBeenCalledWith({
      userId: 12,
      workspaceExternalId: input.workspaceExternalId,
    });
    expect(readSource).toHaveBeenCalledWith(
      314,
      'original-owner',
      'project',
      42,
    );
  });

  it.each([
    { state: 'closed', merged: false },
    { state: 'closed', merged: true },
    { state: 'open', merged: false, draft: true },
  ] satisfies Partial<GitHubPullRequestSource>[])(
    'accepts a same-repository PR with desktop-compatible state %j',
    async (state): Promise<void> => {
      readSource.mockResolvedValue(source(state));
      await expect(resolveCloudPullRequestSource(input)).resolves.toMatchObject(
        {
          number: 42,
          headBranch: 'feature/pr-source',
        },
      );
    },
  );

  it.each(['456', null])(
    'refuses a fork or deleted head repository %j',
    async (headRepoId): Promise<void> => {
      readSource.mockResolvedValue(source({ headRepoId }));
      await expect(resolveCloudPullRequestSource(input)).rejects.toMatchObject({
        code: 'pr_not_in_repository',
      });
    },
  );

  it('maps resource 404 to pr_not_found', async (): Promise<void> => {
    readSource.mockRejectedValue(new GitHubApiError('not found', 404));
    await expect(resolveCloudPullRequestSource(input)).rejects.toMatchObject({
      code: 'pr_not_found',
    });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
    'refuses invalid PR number %j before reads',
    async (number): Promise<void> => {
      await expect(
        resolveCloudPullRequestSource({ ...input, number }),
      ).rejects.toMatchObject({ code: 'pr_not_found' });
      expect(readRepository).not.toHaveBeenCalled();
      expect(readSource).not.toHaveBeenCalled();
    },
  );

  it('does not disguise an installation-token 404 as a missing PR', async (): Promise<void> => {
    const error = new GitHubInstallationTokenError('installation missing', 404);
    readSource.mockRejectedValue(error);
    await expect(resolveCloudPullRequestSource(input)).rejects.toBe(error);
  });

  it.each([
    new GitHubApiError('unauthorized', 401),
    new GitHubApiError('forbidden', 403),
    new GitHubApiError('rate limited', 403, true),
    new GitHubApiError('rate limited', 429, true),
    new GitHubApiError('provider failure', 503),
    new GitHubApiError('network failure', 0, false, 'network'),
  ])(
    'preserves classified GitHub failures %j',
    async (error): Promise<void> => {
      readSource.mockRejectedValue(error);
      await expect(resolveCloudPullRequestSource(input)).rejects.toBe(error);
    },
  );

  it('does not call GitHub when project resolution refuses the caller', async (): Promise<void> => {
    const error = new Error('project unavailable');
    readRepository.mockRejectedValue(error);
    await expect(resolveCloudPullRequestSource(input)).rejects.toBe(error);
    expect(readSource).not.toHaveBeenCalled();
  });

  it.each([
    'pr_not_found',
    'pr_not_in_repository',
  ] satisfies ConstructorParameters<typeof CloudPullRequestSourceError>[0][])(
    'uses host-neutral messages for %s',
    (code): void => {
      expect(new CloudPullRequestSourceError(code).message).not.toMatch(
        /cloud/i,
      );
    },
  );
});
