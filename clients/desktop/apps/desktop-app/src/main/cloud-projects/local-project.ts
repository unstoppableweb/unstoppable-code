import {
  cloudProjectDirectoryNames,
  isSameRepository,
  normalizeRepoRemote,
  type CloudProjectManifest,
  type CloudProjectMatchRequest,
  type CloudProjectRepositoryDraft,
  type CloudProjectRepoListSource,
  type RepoFingerprint,
} from '@canopy/protocol/project-identity';

export interface LocalRepositoryInput {
  remote: string | null;
  name: string;
  sourceKey: string | null;
  cloned: boolean;
}

export interface LocalProjectInput {
  name: string;
  type: 'single-repo' | 'multi-repo';
  root: LocalRepositoryInput | null;
  rootListsRepositories: boolean;
  repositories: readonly LocalRepositoryInput[];
}

export interface LocalRepository {
  fingerprint: RepoFingerprint;
  name: string;
  sourceKey: string | null;
  root: boolean;
  cloned: boolean;
}

export interface LocalProject {
  name: string;
  topology: 'single_repo' | 'multi_repo';
  repoListSource: CloudProjectRepoListSource;
  root: LocalRepository | null;
  repositories: LocalRepository[];
}

function fingerprintOf(remote: string | null): RepoFingerprint | null {
  if (remote === null) return null;
  const normalized = normalizeRepoRemote(remote);
  return normalized === null
    ? null
    : {
        remoteKey: normalized.remoteKey,
        provider: normalized.provider,
        providerRepoId: null,
      };
}

function localRepository(
  input: LocalRepositoryInput,
  root: boolean,
): LocalRepository | null {
  const fingerprint = fingerprintOf(input.remote);
  return fingerprint === null
    ? null
    : {
        fingerprint,
        name: input.name,
        sourceKey: input.sourceKey,
        root,
        cloned: input.cloned,
      };
}

export function describeLocalProject(input: LocalProjectInput): LocalProject {
  const root =
    input.type === 'multi-repo' && input.root !== null
      ? localRepository(input.root, true)
      : null;
  const repositories: LocalRepository[] = root === null ? [] : [root];
  for (const repository of input.repositories) {
    const local = localRepository(repository, false);
    if (
      local !== null &&
      !repositories.some((known) =>
        isSameRepository(known.fingerprint, local.fingerprint),
      )
    )
      repositories.push(local);
  }
  const canopyJson =
    root !== null &&
    input.rootListsRepositories &&
    repositories.every((repository) => repository.root || repository.sourceKey);
  return {
    name: input.name,
    topology: input.type === 'single-repo' ? 'single_repo' : 'multi_repo',
    repoListSource: canopyJson ? 'canopy_json' : 'cloud_manifest',
    root,
    repositories,
  };
}

export function bindsAutomatically(local: LocalProject): boolean {
  return local.topology === 'single_repo' && local.repositories.length === 1;
}

export function matchRequestFor(local: LocalProject): CloudProjectMatchRequest {
  return {
    topology: local.topology,
    rootFingerprint: local.root?.fingerprint ?? null,
    repositories: local.repositories
      .filter((repository) => !repository.root)
      .map((repository) => repository.fingerprint),
  };
}

export function publishedRepositories(
  local: LocalProject,
  manifest: CloudProjectManifest | null,
): CloudProjectRepositoryDraft[] {
  type ManifestRepository = CloudProjectManifest['repositories'][number];
  type Entry =
    | { kind: 'local'; repository: LocalRepository; known?: ManifestRepository }
    | { kind: 'kept'; known: ManifestRepository };
  const existing = manifest?.repositories ?? [];
  const knownFor = (
    repository: LocalRepository,
  ): ManifestRepository | undefined =>
    existing.find((candidate) =>
      isSameRepository(candidate.fingerprint, repository.fingerprint),
    );
  const localEntry = (repository: LocalRepository): Entry => {
    const known = knownFor(repository);
    return known === undefined
      ? { kind: 'local', repository }
      : { kind: 'local', repository, known };
  };
  const canopyJson = local.repoListSource === 'canopy_json';
  const entries: Entry[] =
    canopyJson || local.topology === 'single_repo'
      ? [
          ...local.repositories.filter((repository) => repository.root),
          ...local.repositories.filter((repository) => !repository.root),
        ].map(localEntry)
      : [
          ...existing.map((known): Entry => {
            const repository = local.repositories.find((candidate) =>
              isSameRepository(candidate.fingerprint, known.fingerprint),
            );
            return repository === undefined
              ? { kind: 'kept', known }
              : { kind: 'local', repository, known };
          }),
          ...local.repositories
            .filter((repository) => knownFor(repository) === undefined)
            .map(localEntry),
        ];
  const directories = cloudProjectDirectoryNames(
    entries.map((entry) => ({
      preferred: entry.known?.directoryName ?? null,
      fallback:
        entry.kind === 'local'
          ? entry.repository.name
          : entry.known.directoryName,
      key:
        entry.kind === 'local'
          ? entry.repository.fingerprint.remoteKey
          : entry.known.fingerprint.remoteKey,
    })),
  );
  const root = (entry: Entry): boolean =>
    local.root === null
      ? isManifestRoot(manifest, entry.known)
      : entry.kind === 'local' && entry.repository.root;
  return entries.map((entry, index): CloudProjectRepositoryDraft => {
    const directoryName = directories[index] ?? 'repository';
    if (entry.kind === 'kept')
      return {
        repositoryId: entry.known.repositoryId,
        sourceKey: null,
        fingerprint: entry.known.fingerprint,
        defaultBranch: entry.known.defaultBranch,
        directoryName,
        root: root(entry),
      };
    return {
      repositoryId: entry.known?.repositoryId ?? null,
      sourceKey: canopyJson ? entry.repository.sourceKey : null,
      fingerprint: entry.repository.fingerprint,
      defaultBranch: entry.known?.defaultBranch ?? null,
      directoryName,
      root: root(entry),
    };
  });
}

function isManifestRoot(
  manifest: CloudProjectManifest | null,
  repository: { repositoryId: string } | undefined,
): boolean {
  return (
    manifest !== null &&
    repository !== undefined &&
    manifest.rootRepositoryId === repository.repositoryId
  );
}

export function fitsTopology(
  local: LocalProject,
  manifest: CloudProjectManifest,
): boolean {
  return manifest.topology === local.topology;
}

function asCheckoutOf(
  local: LocalProject,
  manifest: CloudProjectManifest,
): LocalProject {
  const projectRoot = manifest.repositories.find(
    (repository) => repository.repositoryId === manifest.rootRepositoryId,
  );
  if (
    local.root === null ||
    projectRoot === undefined ||
    isSameRepository(projectRoot.fingerprint, local.root.fingerprint)
  )
    return local;
  return {
    ...local,
    repoListSource: 'cloud_manifest',
    root: null,
    repositories: local.repositories.filter((repository) => !repository.root),
  };
}

export interface PublishedList {
  repoListSource: CloudProjectRepoListSource;
  repositories: CloudProjectRepositoryDraft[];
}

export function listToPublish(
  local: LocalProject,
  manifest: null,
): PublishedList;
export function listToPublish(
  local: LocalProject,
  manifest: CloudProjectManifest,
): PublishedList | null;
export function listToPublish(
  local: LocalProject,
  manifest: CloudProjectManifest | null,
): PublishedList | null {
  if (manifest === null)
    return {
      repoListSource: local.repoListSource,
      repositories: publishedRepositories(local, null),
    };
  if (!fitsTopology(local, manifest)) return null;
  const checkout = asCheckoutOf(local, manifest);
  if (manifest.repoListSource === 'canopy_json' && checkout.root === null)
    return null;
  const repositories = publishedRepositories(checkout, manifest);
  return repositoriesDiffer(manifest, repositories, checkout)
    ? { repoListSource: checkout.repoListSource, repositories }
    : null;
}

export function repositoriesDiffer(
  manifest: CloudProjectManifest,
  drafts: readonly CloudProjectRepositoryDraft[],
  checkout: Pick<LocalProject, 'repoListSource' | 'root'>,
): boolean {
  const { repoListSource } = checkout;
  if (manifest.repoListSource !== repoListSource) return true;
  if (manifest.repositories.length !== drafts.length) return true;
  const same = (
    current: CloudProjectManifest['repositories'][number] | undefined,
    draft: CloudProjectRepositoryDraft,
  ): boolean =>
    current !== undefined &&
    current.repositoryId === draft.repositoryId &&
    current.fingerprint.remoteKey === draft.fingerprint.remoteKey &&
    current.sourceKey === draft.sourceKey &&
    current.directoryName === draft.directoryName &&
    (checkout.root === null ||
      isManifestRoot(manifest, current) === draft.root);
  if (repoListSource === 'canopy_json')
    return drafts.some(
      (draft, index) => !same(manifest.repositories[index], draft),
    );
  return drafts.some(
    (draft) =>
      !same(
        manifest.repositories.find(
          (current) => current.repositoryId === draft.repositoryId,
        ),
        draft,
      ),
  );
}
