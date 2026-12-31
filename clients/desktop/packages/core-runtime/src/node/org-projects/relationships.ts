import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import { normalizeRemoteUrl } from '@canopy/protocol/repository-remote-url';

/** Device-private only: excluded from cloud, Portal and telemetry contracts. */
export interface OrgProjectRelationship {
  readonly projectId: string;
  readonly personalWorkspaceId: string;
}

export interface PersonalRepository {
  readonly id: string;
  readonly type: string;
  /** Any present owner, organization or malformed, is not Personal. */
  readonly owner?: { readonly type?: string } | undefined;
  readonly remoteUrl: string | null;
}

/** Device-only comparison. No filesystem, provider lookup, telemetry or catalog mutation. */
export function computeRelationships(
  allProjects: readonly OrgProjectSummary[],
  sidebarItems: readonly PersonalRepository[],
): OrgProjectRelationship[] {
  // A multi-repository project (CAN-3532) is a member's converted multi-repo
  // project. It copies organization repositories, so it is never what one
  // checkout of them belongs to.
  const catalog = allProjects.filter(
    (project): boolean => project.topology !== 'multi-repo',
  );
  const relationships: OrgProjectRelationship[] = [];
  for (const item of sidebarItems) {
    if (
      item.type === 'single-repo' &&
      item.owner?.type === undefined &&
      item.remoteUrl
    ) {
      const remote = normalizeRemoteUrl(item.remoteUrl, true);
      if (remote === null) continue;
      const aliases = catalog.filter((project): boolean => {
        const repository = project.repository;
        if (repository === null || (repository.provider === 'github') === false)
          return false;
        const identity = normalizeRemoteUrl(
          `https://${repository.host}/${repository.owner}/${repository.name}`,
          true,
        );
        return identity === remote;
      });
      const verified = aliases.filter(
        (project): boolean =>
          project.repository?.verification === 'VERIFIED' &&
          Boolean(project.repository.providerRepoId),
      );
      const ids = new Set(
        verified.map(
          (project): string | null | undefined =>
            project.repository?.providerRepoId,
        ),
      );
      if (ids.size > 1) continue;
      // A verified alias resolves the immutable identity. Other verified
      // catalog definitions of that identity can use its renamed alias.
      // Name-only fallback has no such evidence and must be unambiguous.
      const verifiedId = verified[0]?.repository?.providerRepoId;
      const host = remote.split('/')[0];
      const candidates =
        verified.length > 0
          ? catalog.filter(
              (project): boolean =>
                project.repository?.provider === 'github' &&
                project.repository.host.toLowerCase() === host &&
                project.repository.verification === 'VERIFIED' &&
                project.repository.providerRepoId === verifiedId,
            )
          : aliases.length === 1
            ? aliases
            : [];
      for (const project of candidates) {
        if (project.state === 'ACTIVE' && project.capabilities.use)
          relationships.push({
            projectId: project.id,
            personalWorkspaceId: item.id,
          });
      }
    }
  }
  return relationships;
}
