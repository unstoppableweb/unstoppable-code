import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import { computeRelationships } from '@canopy/core-runtime/node/org-projects/links-service';

// The same-repository rule moved to core-runtime with the daemon's org project
// links (CAN-10302); main's folder inspection and materialization still use it.
export {
  computeRelationships,
  type PersonalRepository,
} from '@canopy/core-runtime/node/org-projects/links-service';

/**
 * A project whose repository a member's multi-repo project may gather
 * (CAN-3532), which is what the server accepts: an ACTIVE, usable,
 * organization-visible, single-repository local code project.
 */
export function holdsOrganizationRepository(
  project: OrgProjectSummary,
): boolean {
  return (
    project.state === 'ACTIVE' &&
    project.capabilities.use &&
    project.kind === 'CODE' &&
    project.location === 'LOCAL' &&
    project.purpose !== 'default-chats' &&
    project.visibility !== 'private' &&
    project.topology !== 'multi-repo' &&
    project.repository !== null
  );
}

/** One organization's catalog; `null` when it has never been fetched. */
export interface OrganizationCatalog {
  readonly organizationId: string;
  readonly projects: readonly OrgProjectSummary[] | null;
}

export interface OrganizationRepositoryMatch {
  readonly organizationId: string;
  readonly project: OrgProjectSummary;
}

/**
 * The projects, across the member's organizations, whose repository is the one
 * at `remoteUrl`: the same-repository rule ({@link computeRelationships}) over
 * each organization's whole catalog, so a verified identity resolves renamed
 * aliases, keeping only the projects `accepts` takes. `unknown` is set when a
 * catalog has never been fetched, since that organization could hold the
 * repository too.
 */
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
