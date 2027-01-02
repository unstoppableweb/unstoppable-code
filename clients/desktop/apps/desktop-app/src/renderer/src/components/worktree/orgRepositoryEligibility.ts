import { useEffect, useState } from 'react';
import type { OrgMultiRepoRepositoryEligibility } from '@canopy/desktop-shared/types';
import { orgOutsideRepositoriesText } from '@canopy/desktop-shared/lib/org-multi-repo-copy';

export interface OrgRepositoryEligibility {
  organizationName: string;
  repositories: Readonly<Record<string, OrgMultiRepoRepositoryEligibility>>;
}

export function useOrgRepositoryEligibility(
  workspaceId: string,
  organizationOwned: boolean,
  repoPaths: readonly string[],
  active: boolean,
): OrgRepositoryEligibility | null {
  const [eligibility, setEligibility] =
    useState<OrgRepositoryEligibility | null>(null);
  const pathsKey = repoPaths.join('\n');

  useEffect(() => {
    if (!organizationOwned || !active || pathsKey === '') return;
    let cancelled = false;
    window.api.orgProjects
      .checkRepositories({ workspaceId, repoPaths: pathsKey.split('\n') })
      .then((result): void => {
        if (cancelled || result.kind !== 'checked') return;
        setEligibility({
          organizationName: result.organizationName,
          repositories: result.repositories,
        });
      })
      .catch((): void => undefined);
    return (): void => {
      cancelled = true;
    };
  }, [workspaceId, organizationOwned, active, pathsKey]);

  return organizationOwned ? eligibility : null;
}

export type OrgRepositoryCandidate =
  | { kind: 'folder'; repoPath: string; name: string }
  | { kind: 'remote'; remoteUrl: string; name: string };

export async function orgRepositoryRefusal(
  workspaceId: string,
  candidate: OrgRepositoryCandidate,
): Promise<string | null> {
  const key =
    candidate.kind === 'folder' ? candidate.repoPath : candidate.remoteUrl;
  try {
    const result = await window.api.orgProjects.checkRepositories(
      candidate.kind === 'folder'
        ? { workspaceId, repoPaths: [key] }
        : { workspaceId, remoteUrls: [key] },
    );
    if (result.kind === 'not-organization') return null;
    if (result.kind === 'failed') return result.message;
    return result.repositories[key] === 'outside'
      ? orgOutsideRepositoriesText([candidate.name], result.organizationName)
      : null;
  } catch {
    return null;
  }
}

export function repositoryNameFromUrl(remoteUrl: string): string {
  const last = remoteUrl.trim().split(/[/:]/).filter(Boolean).pop();
  return last ? last.replace(/\.git$/, '') : remoteUrl;
}
