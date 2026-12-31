import type { WorkspaceRepoData } from '../../workspace/workspace-config-types';
export interface SourceChangeBindingsDecision {
  kind: 'workspace.sourceChanges.bindings';
  manifestRepositories: { id: string; name: string; url: string }[];
  repositoryAdds: { repoId: string; repoPath?: string }[];
  repositoryRemovals: string[];
}

/**
 * Removed repositories become local; manifest repositories take its name and
 * URL; a manifest repository without a binding is added only with a path.
 */
export function syncSourceChangeRepoBindings(
  repos: WorkspaceRepoData[],
  decision: SourceChangeBindingsDecision,
): { repos: WorkspaceRepoData[]; updated: boolean } {
  const manifestRepos = new Map(
    decision.manifestRepositories.map((repo) => [repo.id, repo]),
  );
  const requestedAddsById = new Map(
    decision.repositoryAdds.map((repo) => [repo.repoId, repo]),
  );
  const requestedRemovals = new Set(decision.repositoryRemovals);
  const nextRepos: WorkspaceRepoData[] = repos.map(
    (repo): WorkspaceRepoData => {
      if (requestedRemovals.has(repo.id)) {
        return {
          ...repo,
          source: 'local',
          hooks: undefined,
        };
      }

      const manifestRepo = manifestRepos.get(repo.id);
      if (!manifestRepo) {
        return repo;
      }

      return {
        ...repo,
        name: manifestRepo.name,
        source: 'manifest',
        manifestUrl: manifestRepo.url,
      };
    },
  );

  for (const manifestRepo of Array.from(manifestRepos.values())) {
    if (nextRepos.some((repo) => repo.id === manifestRepo.id)) {
      continue;
    }

    const repoPath = requestedAddsById.get(manifestRepo.id)?.repoPath;
    if (!repoPath) {
      continue;
    }

    nextRepos.push({
      id: manifestRepo.id,
      name: manifestRepo.name,
      repoPath,
      source: 'manifest',
      manifestUrl: manifestRepo.url,
    });
  }

  const updated = JSON.stringify(nextRepos) !== JSON.stringify(repos);
  return { repos: updated ? nextRepos : repos, updated };
}
