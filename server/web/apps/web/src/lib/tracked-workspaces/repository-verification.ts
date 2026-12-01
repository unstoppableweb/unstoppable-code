import {
  getInstallationRepository,
  getInstallationRepositoryByName,
} from '@/lib/github/app-client';
import {
  loadOrganizationGitHubConnection,
  requireActiveGitHubConnection,
} from '@/lib/teams/github-connection-service';
import { mapGitHubError } from '@/lib/teams/github-repository-picker-service';
import { CANONICAL_GITHUB_REPOSITORY_ID } from './github-repository-id';
import type { RepositoryVerifier } from './tracked-workspace-mutations';

/**
 * CAN-2945: a client-supplied `providerRepoId` is only stored VERIFIED after
 * the organization's own GitHub App installation confirms it can see that
 * repository. The verifier returns GitHub's canonical id and coordinates so
 * the service deduplicates and persists what the installation reports, never
 * the client's copy.
 *
 * - An id that is not a canonical positive decimal (`01`, `1e3`, `+1`, `0x10`)
 *   or a repository outside the installation yields `null`, which the service
 *   reports as a per-row `repository-not-in-installation` outcome.
 * - A missing or suspended connection and GitHub outages throw a
 *   TeamServiceError so the whole request fails with a typed status instead of
 *   every row silently reading as missing.
 */
export const verifyRepositoryInInstallation: RepositoryVerifier = async (
  organizationId,
  providerRepoId,
) => {
  const { installationId } =
    await requireActiveGitHubConnection(organizationId);
  if (!CANONICAL_GITHUB_REPOSITORY_ID.test(providerRepoId)) {
    return null;
  }
  const numericId = Number(providerRepoId);
  if (!Number.isSafeInteger(numericId)) {
    return null;
  }
  let repository: Awaited<ReturnType<typeof getInstallationRepository>>;
  try {
    repository = await getInstallationRepository(installationId, numericId);
  } catch (error) {
    throw mapGitHubError(error);
  }
  return repository === null
    ? null
    : {
        providerRepoId: String(repository.id),
        owner: repository.owner,
        name: repository.name,
        defaultBranch: repository.defaultBranch,
      };
};

export async function verifyRepositoryByName(
  organizationId: number,
  owner: string,
  name: string,
): Promise<Awaited<ReturnType<RepositoryVerifier>>> {
  const connection = await loadOrganizationGitHubConnection(organizationId);
  if (!connection || connection.status !== 'ACTIVE') return null;
  const installationId = connection.installationId;
  let repository: Awaited<ReturnType<typeof getInstallationRepositoryByName>>;
  try {
    repository = await getInstallationRepositoryByName(
      installationId,
      owner,
      name,
    );
  } catch (error) {
    throw mapGitHubError(error);
  }
  return repository === null
    ? null
    : {
        providerRepoId: String(repository.id),
        owner: repository.owner,
        name: repository.name,
        defaultBranch: repository.defaultBranch,
      };
}
