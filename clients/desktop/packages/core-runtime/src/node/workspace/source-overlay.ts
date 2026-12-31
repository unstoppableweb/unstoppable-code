export interface SourceOverlayLocalRepo {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
  readonly scripts?: unknown;
  readonly hooks?: unknown;
}

export interface SourceOverlayManifestRepo {
  readonly id: string;
  readonly url?: string;
}

export type SourceOverlayRepo<LocalRepo extends SourceOverlayLocalRepo> =
  | (LocalRepo & { source: 'local' })
  | {
      id: string;
      name: LocalRepo['name'];
      repoPath: LocalRepo['repoPath'];
      source: 'manifest';
      manifestUrl: string | undefined;
      scripts: LocalRepo['scripts'];
      hooks: LocalRepo['hooks'];
    };

export interface SourceOverlay<
  LocalRepo extends SourceOverlayLocalRepo,
  ManifestRepo extends SourceOverlayManifestRepo,
> {
  readonly repos: SourceOverlayRepo<LocalRepo>[];
  readonly suppressedManifestRepos: ManifestRepo[];
  readonly unresolvedManifestRepoIds: string[];
}

function normalizeSuppressedRepoIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const repoIds = value.filter((repoId): repoId is string => {
    return typeof repoId === 'string' && repoId.length > 0;
  });

  return repoIds.length > 0 ? repoIds : undefined;
}

export { normalizeSuppressedRepoIds };

export function overlaySourceRepos<
  LocalRepo extends SourceOverlayLocalRepo,
  ManifestRepo extends SourceOverlayManifestRepo,
>(
  localConfig: {
    readonly repos: readonly LocalRepo[];
    readonly suppressedRepoIds?: readonly string[];
  },
  manifest: { readonly repos?: readonly ManifestRepo[] },
): SourceOverlay<LocalRepo, ManifestRepo> {
  type WorkspaceRepoData = SourceOverlayRepo<LocalRepo>;
  type CanopyJsonRepoEntry = ManifestRepo;

  const localRepoById = new Map(
    localConfig.repos.map((repo) => [repo.id, repo]),
  );
  const manifestRepoIds = new Set<string>();
  const suppressedRepoIds = new Set(localConfig.suppressedRepoIds ?? []);
  const effectiveRepos: WorkspaceRepoData[] = [];
  const suppressedManifestRepos: CanopyJsonRepoEntry[] = [];
  const unresolvedManifestRepoIds: string[] = [];

  for (const manifestRepo of manifest.repos ?? []) {
    manifestRepoIds.add(manifestRepo.id);
    if (suppressedRepoIds.has(manifestRepo.id)) {
      suppressedManifestRepos.push(manifestRepo);
      continue;
    }

    const localRepo = localRepoById.get(manifestRepo.id);
    if (!localRepo) {
      unresolvedManifestRepoIds.push(manifestRepo.id);
      continue;
    }

    effectiveRepos.push({
      id: manifestRepo.id,
      name: localRepo.name,
      repoPath: localRepo.repoPath,
      source: 'manifest',
      manifestUrl: manifestRepo.url,
      scripts: localRepo.scripts,
      hooks: localRepo.hooks,
    });
  }

  for (const localRepo of localConfig.repos) {
    if (manifestRepoIds.has(localRepo.id)) {
      continue;
    }

    effectiveRepos.push({
      ...localRepo,
      source: 'local',
    });
  }

  return {
    repos: effectiveRepos,
    suppressedManifestRepos,
    unresolvedManifestRepoIds,
  };
}
