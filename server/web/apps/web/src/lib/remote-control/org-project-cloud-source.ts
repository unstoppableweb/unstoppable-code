import type { OrgProjectRepository } from '@canopy/protocol/org-projects';
import type { CloudRepositorySourceInput } from '@/lib/cloud/cloud-repository-contracts';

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

export interface OrgProjectCloudCopy {
  readonly localId: string;
  readonly fullName: string;
  readonly providerRepoId: string | null;
}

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
