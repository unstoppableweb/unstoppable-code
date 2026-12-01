import type { OrgProjectRepository } from '@canopy/protocol/org-projects';
import type { CloudRepositorySourceInput } from '@/lib/cloud/cloud-repository-contracts';

/**
 * The repository source "From my org"'s Add to Cloud creates from (REG-3091):
 * the organization's GitHub installation and the repository's GitHub id, or
 * its URL while the catalog has no id for it yet. The route checks both
 * against the organization's installation.
 */
export function orgProjectCloudSource(
  repository: Pick<
    OrgProjectRepository,
    'host' | 'owner' | 'name' | 'providerRepoId'
  >,
  installationId: string,
): CloudRepositorySourceInput {
  return repository.providerRepoId === null
    ? {
        source: 'github-url',
        url: `https://${repository.host}/${repository.owner}/${repository.name}`,
      }
    : {
        source: 'github-picker',
        installationId,
        providerRepoId: repository.providerRepoId,
      };
}

/** A cloud repository project that may be a copy of a catalog project. */
export interface OrgProjectCloudCopy {
  readonly localId: string;
  readonly fullName: string;
  readonly providerRepoId: string | null;
}

/**
 * The cloud copy of a catalog repository: the same GitHub repository id when
 * both sides have one, so a rename keeps its copy; otherwise the same full
 * name, whatever its case.
 */
export function findOrgProjectCloudCopy(
  repository: Pick<OrgProjectRepository, 'owner' | 'name' | 'providerRepoId'>,
  copies: readonly OrgProjectCloudCopy[],
): string | undefined {
  const fullName = `${repository.owner}/${repository.name}`.toLowerCase();
  return copies.find((copy): boolean =>
    repository.providerRepoId !== null && copy.providerRepoId !== null
      ? copy.providerRepoId === repository.providerRepoId
      : copy.fullName.toLowerCase() === fullName,
  )?.localId;
}
