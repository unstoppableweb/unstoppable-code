import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import { computeRelationships } from '@canopy/core-runtime/node/org-projects/relationships';

export {
  computeRelationships,
  type PersonalRepository,
} from '@canopy/core-runtime/node/org-projects/relationships';
export { holdsOrganizationRepository } from '@canopy/core-runtime/node/org-projects/folder-inspection-policy';

export interface OrganizationCatalog {
  readonly organizationId: string;
  readonly projects: readonly OrgProjectSummary[] | null;
}

export interface OrganizationRepositoryMatch {
  readonly organizationId: string;
  readonly project: OrgProjectSummary;
}

export function matchOrganizationRepository(
  catalogs: readonly OrganizationCatalog[],
  remoteUrl: string,
  accepts: (project: OrgProjectSummary) => boolean,
): { matches: OrganizationRepositoryMatch[]; unknown: boolean } {
  const matches: OrganizationRepositoryMatch[] = [];
  let unknown = false;
  for (const { organizationId, projects } of catalogs) {
    if (projects === null) {
      unknown = true;
      continue;
    }
    for (const relationship of computeRelationships(projects, [
      { id: 'repository', type: 'single-repo', remoteUrl },
    ])) {
      const project = projects.find(
        (candidate): boolean => candidate.id === relationship.projectId,
      );
      if (project && accepts(project))
        matches.push({ organizationId, project });
    }
  }
  return { matches, unknown };
}
