import {
  evaluateRepositoryCreationCapability,
  type GitHubRepositoryCreateRefusal,
  type GitHubRepositoryCreateRejection,
  type GitHubRepositoryCreateResult,
  type GitHubUserInstallation,
  type GitHubUserRepository,
} from '@/lib/github/app-client';
import type { GitHubRepositoryCreationCapabilityState } from '@/lib/github/cloud-connection-contracts';
import { GITHUB_CLOUD_REPOSITORY_MAX_CURSOR } from '@/lib/github/cloud-repository-listing-contracts';
import { parseGitHubRepositoryUrl } from '@/lib/github/repository-url';
import {
  composeCloudMultiRepoSnapshot,
  type CloudManifestMultiRepoChild,
  type CloudManifestScripts,
  type CloudManifestSnapshot,
} from './cloud-manifest';
import { isCloudMultiRepoProjectCreationEnabled } from './cloud-multi-repo-creation-policy';
import type { CloudRepositorySourceInput } from './cloud-repository-contracts';
import { CloudRepositoryError } from './cloud-repository-errors';
import {
  connectionFailure,
  GitHubCredentialRejected,
  namingRepository,
  repositoryFailure,
  type CloudRepositoryTypedFailure,
  type ProvisioningRun,
} from './cloud-repository-run';
import type {
  CloudRepositoryChildIdentity,
  CloudRepositoryResolvedIdentity,
  CloudWorkspaceRepositoryMetadata,
} from './cloud-repository-store';

const DESCRIPTION_COLUMN_MAX_LENGTH = 1024;

export interface ResolvedRepository {
  readonly identity: CloudRepositoryResolvedIdentity;
  readonly metadata: CloudWorkspaceRepositoryMetadata;
  readonly childMetadata: readonly CloudWorkspaceRepositoryMetadata[];
  readonly snapshot: CloudManifestSnapshot;
}

interface ResolvedChild {
  readonly identity: CloudRepositoryChildIdentity;
  readonly metadata: CloudWorkspaceRepositoryMetadata;
  readonly scripts: CloudManifestScripts;
}

type IdentityFields = Omit<CloudRepositoryResolvedIdentity, 'children'>;

export type CloudRepositoryGitHubRun = Pick<
  ProvisioningRun,
  'github' | 'target'
>;

type CreateNewSource = Extract<
  CloudRepositorySourceInput,
  { source: 'create-new' }
>;

async function listInstallations(
  run: CloudRepositoryGitHubRun,
): Promise<readonly GitHubUserInstallation[]> {
  return run.github(
    (port, token) => port.listInstallations(token),
    'installation',
  );
}

async function repositoryById(
  run: CloudRepositoryGitHubRun,
  id: string,
): Promise<GitHubUserRepository> {
  const repository = await run.github((port, token) =>
    port.getRepositoryById(token, id),
  );
  if (repository === null)
    throw repositoryFailure('cloud-repository-not-found');
  return repository;
}

function sameLogin(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

async function installationCovers(
  run: CloudRepositoryGitHubRun,
  installation: GitHubUserInstallation,
  repository: GitHubUserRepository,
): Promise<boolean> {
  if (installation.repositorySelection === 'all') {
    return repository.owner.id === installation.accountId;
  }
  let page: number | null = 1;
  for (
    let scanned = 0;
    page !== null &&
    page <= GITHUB_CLOUD_REPOSITORY_MAX_CURSOR &&
    scanned < GITHUB_CLOUD_REPOSITORY_MAX_CURSOR;
    scanned += 1
  ) {
    const current: number = page;
    const listing = await run.github(
      (port, token) =>
        port.listInstallationRepositories(token, installation.id, {
          page: current,
        }),
      'installation',
    );
    if (listing.repositories.some((entry) => entry.id === repository.id)) {
      return true;
    }
    page = listing.nextPage;
  }
  if (page !== null) {
    throw repositoryFailure('cloud-repository-provisioning-failed');
  }
  return false;
}

async function eligibleSource(
  run: CloudRepositoryGitHubRun,
  repository: GitHubUserRepository,
  installation: GitHubUserInstallation,
  options: { readonly requireHead: boolean },
): Promise<string> {
  if (
    repository.owner.id !== installation.accountId ||
    !sameLogin(repository.owner.login, installation.accountLogin)
  ) {
    throw repositoryFailure('cloud-repository-owner-mismatch');
  }
  if (installation.suspended) {
    throw connectionFailure('github-cloud-needs-install');
  }
  if (repository.permission !== 'write' && repository.permission !== 'admin') {
    throw repositoryFailure('cloud-repository-read-only');
  }
  if (repository.archived) throw repositoryFailure('cloud-repository-archived');
  if (options.requireHead && repository.defaultBranch === null) {
    throw repositoryFailure('cloud-repository-empty');
  }
  if (!(await installationCovers(run, installation, repository))) {
    throw repositoryFailure('cloud-repository-not-installed');
  }
  return run.target(installation.id);
}

async function readHead(
  run: ProvisioningRun,
  repository: GitHubUserRepository,
  branch: string,
): Promise<string> {
  const head = await run.github((port, token) =>
    port.getBranchHead(token, repository.owner.login, repository.name, branch),
  );
  if (head === null) throw repositoryFailure('cloud-repository-empty');
  if (head.name !== branch) {
    throw repositoryFailure('cloud-repository-provisioning-failed');
  }
  return head.commitSha;
}

async function readSnapshot(
  run: ProvisioningRun,
  repository: GitHubUserRepository,
  branch: string,
  installations: readonly GitHubUserInstallation[],
): Promise<{
  readonly snapshot: CloudManifestSnapshot;
  readonly children: readonly ResolvedChild[];
}> {
  const commitSha = await readHead(run, repository, branch);
  const manifest = await run.github((port, token) =>
    port.readManifest({
      token,
      owner: repository.owner.login,
      repo: repository.name,
      commitSha,
      multiRepo: isCloudMultiRepoProjectCreationEnabled(),
    }),
  );
  if (!manifest.ok) throw manifest.error;
  if (!('kind' in manifest)) {
    return { snapshot: manifest.snapshot, children: [] };
  }
  const children = await resolveChildRepositories(run, manifest.root.children, {
    rootRepoId: repository.id,
    installations,
  });
  const composed = composeCloudMultiRepoSnapshot({
    root: manifest.root,
    commitSha: manifest.commitSha,
    fileName: manifest.fileName,
    hash: manifest.hash,
    envPrefixes: manifest.envPrefixes,
    childManifests: new Map(
      children.map((child) => [child.identity.manifestRepoId, child.scripts]),
    ),
  });
  if (!composed.ok) throw composed.error;
  return { snapshot: composed.snapshot, children };
}

function childrenOf(
  snapshot: CloudManifestSnapshot,
  resolved: readonly ResolvedChild[],
): readonly ResolvedChild[] {
  if (snapshot.schemaVersion === 1) return [];
  return snapshot.repos.map((repo) => {
    const child = resolved.find(
      (candidate) => candidate.identity.manifestRepoId === repo.id,
    );
    if (child === undefined) throw new Error('Composed child was not resolved');
    return child;
  });
}

function metadataOf(
  run: ProvisioningRun,
  repository: GitHubUserRepository,
): CloudWorkspaceRepositoryMetadata {
  const updatedAt =
    repository.updatedAt === null ? null : new Date(repository.updatedAt);
  return {
    visibility: repository.visibility,
    description:
      repository.description !== null &&
      repository.description.length <= DESCRIPTION_COLUMN_MAX_LENGTH
        ? repository.description
        : null,
    providerUpdatedAt:
      updatedAt === null || Number.isNaN(updatedAt.getTime())
        ? null
        : updatedAt,
    verifiedAt: run.deps.now(),
  };
}

async function eligibleIdentity(
  run: ProvisioningRun,
  repository: GitHubUserRepository,
  installation: GitHubUserInstallation,
): Promise<IdentityFields> {
  const coreProjectSourceId = await eligibleSource(
    run,
    repository,
    installation,
    { requireHead: true },
  );
  const defaultBranch = repository.defaultBranch;
  if (defaultBranch === null) throw repositoryFailure('cloud-repository-empty');
  return {
    providerRepoId: repository.id,
    ownerId: repository.owner.id,
    ownerLogin: repository.owner.login,
    repoName: repository.name,
    defaultBranch,
    installationId: installation.id,
    coreProjectSourceId,
  };
}

async function resolveWith(
  run: ProvisioningRun,
  repository: GitHubUserRepository,
  installation: GitHubUserInstallation,
  installations: readonly GitHubUserInstallation[],
): Promise<ResolvedRepository> {
  const identity = await eligibleIdentity(run, repository, installation);
  const read = await readSnapshot(
    run,
    repository,
    identity.defaultBranch,
    installations,
  );
  const children = childrenOf(read.snapshot, read.children);
  return {
    identity:
      children.length === 0
        ? identity
        : { ...identity, children: children.map((child) => child.identity) },
    metadata: metadataOf(run, repository),
    childMetadata: children.map((child) => child.metadata),
    snapshot: read.snapshot,
  };
}

function ownerInstallation(
  installations: readonly GitHubUserInstallation[],
  repository: GitHubUserRepository,
): GitHubUserInstallation {
  const owned = installations.filter(
    (candidate) => candidate.accountId === repository.owner.id,
  );
  const installation =
    owned.find((candidate) => !candidate.suspended) ?? owned.at(0);
  if (installation === undefined) {
    throw connectionFailure('github-cloud-needs-install');
  }
  return installation;
}

function fullNameOf(identity: {
  readonly ownerLogin: string;
  readonly repoName: string;
}): string {
  return `${identity.ownerLogin}/${identity.repoName}`;
}

async function resolveChild(
  run: ProvisioningRun,
  child: CloudManifestMultiRepoChild,
  mounted: Set<string>,
  installations: readonly GitHubUserInstallation[],
): Promise<ResolvedChild> {
  const repository = await run.github((port, token) =>
    port.getRepository(token, child.ownerLogin, child.repoName),
  );
  if (repository === null) {
    throw repositoryFailure('cloud-repository-not-found');
  }
  if (mounted.has(repository.id)) {
    throw repositoryFailure('cloud-repository-manifest-invalid');
  }
  mounted.add(repository.id);
  const installation = ownerInstallation(installations, repository);
  const identity = await eligibleIdentity(run, repository, installation);
  const commitSha = await readHead(run, repository, identity.defaultBranch);
  const manifest = await run.github((port, token) =>
    port.readChildManifest({
      scriptOverrides: child.scriptOverrides,
      token,
      owner: repository.owner.login,
      repo: repository.name,
      commitSha,
    }),
  );
  if (!manifest.ok) throw manifest.error;
  return {
    identity: { ...identity, manifestRepoId: child.id },
    metadata: metadataOf(run, repository),
    scripts: manifest.scripts,
  };
}

async function resolveChildRepositories(
  run: ProvisioningRun,
  children: readonly CloudManifestMultiRepoChild[],
  context: {
    readonly rootRepoId: string;
    readonly installations: readonly GitHubUserInstallation[];
  },
): Promise<ResolvedChild[]> {
  const mounted = new Set([context.rootRepoId]);
  const resolved: ResolvedChild[] = [];
  for (const child of children) {
    resolved.push(
      await namingRepository(fullNameOf(child), () =>
        resolveChild(run, child, mounted, context.installations),
      ),
    );
  }
  return resolved;
}

function installationById(
  installations: readonly GitHubUserInstallation[],
  installationId: string,
): GitHubUserInstallation {
  const installation = installations.find(
    (candidate) => candidate.id === installationId,
  );
  if (installation === undefined) {
    throw connectionFailure('github-cloud-needs-install');
  }
  return installation;
}

export async function resolvePickedRepository(
  run: ProvisioningRun,
  source: Extract<CloudRepositorySourceInput, { source: 'github-picker' }>,
): Promise<ResolvedRepository> {
  const repository = await repositoryById(run, source.providerRepoId);
  const installations = await listInstallations(run);
  const installation = installationById(installations, source.installationId);
  return resolveWith(run, repository, installation, installations);
}

export async function resolveUrlRepository(
  run: ProvisioningRun,
  source: Extract<CloudRepositorySourceInput, { source: 'github-url' }>,
): Promise<ResolvedRepository> {
  const parsed = parseGitHubRepositoryUrl(source.url);
  if (!parsed.ok) throw repositoryFailure('cloud-repository-url-invalid');
  const repository = await run.github((port, token) =>
    port.getRepository(token, parsed.owner, parsed.repo),
  );
  if (repository === null)
    throw repositoryFailure('cloud-repository-not-found');
  const installations = await listInstallations(run);
  return resolveWith(
    run,
    repository,
    ownerInstallation(installations, repository),
    installations,
  );
}

export async function resolveCreatedRepository(
  run: ProvisioningRun,
  source: CreateNewSource,
  providerRepoId: string,
): Promise<ResolvedRepository> {
  const repository = await repositoryById(run, providerRepoId);
  const installations = await listInstallations(run);
  const installation = installationById(installations, source.installationId);
  return resolveWith(run, repository, installation, installations);
}

async function revalidateFrozen(
  run: ProvisioningRun,
  frozen: IdentityFields,
  installations: () => Promise<readonly GitHubUserInstallation[]>,
  readSnapshot: boolean,
): Promise<GitHubUserRepository> {
  const repository = await repositoryById(run, frozen.providerRepoId);
  if (
    repository.owner.id !== frozen.ownerId ||
    repository.owner.login !== frozen.ownerLogin ||
    repository.name !== frozen.repoName ||
    (readSnapshot && repository.defaultBranch !== frozen.defaultBranch)
  ) {
    throw repositoryFailure('cloud-repository-identity-changed');
  }
  const installation = installationById(
    await installations(),
    frozen.installationId,
  );
  const sourceId = await eligibleSource(run, repository, installation, {
    requireHead: readSnapshot,
  });
  if (sourceId !== frozen.coreProjectSourceId) {
    throw repositoryFailure('cloud-repository-identity-changed');
  }
  return repository;
}

const CHILD_IDENTITY_KEYS = [
  'providerRepoId',
  'ownerId',
  'ownerLogin',
  'repoName',
  'defaultBranch',
  'installationId',
  'coreProjectSourceId',
  'manifestRepoId',
] as const;

function sameChildren(
  frozen: readonly CloudRepositoryChildIdentity[],
  resolved: readonly CloudRepositoryChildIdentity[],
): boolean {
  return (
    frozen.length === resolved.length &&
    frozen.every((child, index) =>
      CHILD_IDENTITY_KEYS.every((key) => child[key] === resolved[index][key]),
    )
  );
}

export async function revalidateFrozenRepository(
  run: ProvisioningRun,
  frozen: CloudRepositoryResolvedIdentity,
  options: { readonly readSnapshot: boolean },
): Promise<ResolvedRepository | null> {
  let listed: readonly GitHubUserInstallation[] | null = null;
  const installations = async (): Promise<readonly GitHubUserInstallation[]> =>
    (listed ??= await listInstallations(run));
  const repository = await revalidateFrozen(
    run,
    frozen,
    installations,
    options.readSnapshot,
  );
  const frozenChildren = frozen.children ?? [];
  if (!options.readSnapshot) {
    for (const child of frozenChildren) {
      await namingRepository(fullNameOf(child), () =>
        revalidateFrozen(run, child, installations, false),
      );
    }
    return null;
  }
  const read = await readSnapshot(
    run,
    repository,
    frozen.defaultBranch,
    await installations(),
  );
  const children = childrenOf(read.snapshot, read.children);
  if (
    !sameChildren(
      frozenChildren,
      children.map((child) => child.identity),
    )
  ) {
    throw repositoryFailure('cloud-repository-identity-changed');
  }
  return {
    identity: frozen,
    metadata: metadataOf(run, repository),
    childMetadata: children.map((child) => child.metadata),
    snapshot: read.snapshot,
  };
}

export interface CloudStoredRepositoryAccess {
  readonly providerRepoId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly installationId: string;
  readonly coreProjectSourceId: string;
}

export async function reverifyStoredRepositories(
  run: CloudRepositoryGitHubRun,
  repositories: readonly CloudStoredRepositoryAccess[],
): Promise<void> {
  let listed: readonly GitHubUserInstallation[] | null = null;
  for (const stored of repositories) {
    await namingRepository(fullNameOf(stored), async () => {
      const repository = await repositoryById(run, stored.providerRepoId);
      if (
        !sameLogin(repository.owner.login, stored.ownerLogin) ||
        repository.name !== stored.repoName
      ) {
        throw repositoryFailure('cloud-repository-identity-changed');
      }
      listed ??= await listInstallations(run);
      const sourceId = await eligibleSource(
        run,
        repository,
        installationById(listed, stored.installationId),
        { requireHead: false },
      );
      if (sourceId !== stored.coreProjectSourceId) {
        throw repositoryFailure('cloud-repository-identity-changed');
      }
    });
  }
}

function capabilityFailure(
  state: Exclude<GitHubRepositoryCreationCapabilityState, 'READY'>,
): CloudRepositoryTypedFailure {
  switch (state) {
    case 'OWNER_MISMATCH':
      return repositoryFailure('cloud-repository-owner-mismatch');
    case 'NEEDS_INSTALL':
      return connectionFailure('github-cloud-needs-install');
    case 'NEEDS_APPROVAL':
      return repositoryFailure('cloud-repository-forbidden');
  }
}

function refusalFailure(
  reason: GitHubRepositoryCreateRefusal,
): CloudRepositoryTypedFailure {
  switch (reason) {
    case 'INVALID_NAME':
      return repositoryFailure('cloud-repository-name-invalid');
    case 'INVALID_DESCRIPTION':
      return repositoryFailure('cloud-repository-request-invalid');
    default:
      return capabilityFailure(reason);
  }
}

function rejectionFailure(
  reason: GitHubRepositoryCreateRejection,
): CloudRepositoryTypedFailure {
  switch (reason) {
    case 'unauthorized':
      return new GitHubCredentialRejected();
    case 'rate-limited':
      return connectionFailure('github-rate-limited');
    case 'name-taken':
      return repositoryFailure('cloud-repository-name-taken');
    case 'not-found':
      return connectionFailure('github-cloud-installation-not-visible');
    case 'forbidden':
    case 'validation':
    case 'other':
      return repositoryFailure('cloud-repository-forbidden');
  }
}

function creationUncertain(run: ProvisioningRun): CloudRepositoryError {
  return new CloudRepositoryError('cloud-repository-creation-uncertain', {
    details: { requestId: run.request.externalId },
  });
}

export async function markCreationUncertain(
  run: ProvisioningRun,
): Promise<CloudRepositoryError> {
  await run.deps.store.persistCreationProgress(run.lease, {
    phase: 'CREATE_UNCERTAIN',
  });
  return creationUncertain(run);
}

async function undoDispatch(run: ProvisioningRun): Promise<void> {
  await run.deps.store.persistCreationProgress(run.lease, {
    phase: 'ADMITTED',
  });
}

async function assertNameFree(
  run: ProvisioningRun,
  installation: GitHubUserInstallation,
  name: string,
): Promise<void> {
  const existing = await run.github((port, token) =>
    port.getRepository(token, installation.accountLogin, name),
  );
  if (
    existing !== null &&
    existing.owner.id === installation.accountId &&
    sameLogin(existing.name, name)
  ) {
    throw repositoryFailure('cloud-repository-name-taken');
  }
}

export async function dispatchCreateNew(
  run: ProvisioningRun,
  source: CreateNewSource,
): Promise<string> {
  const installation = installationById(
    await listInstallations(run),
    source.installationId,
  );
  const capability = evaluateRepositoryCreationCapability(
    installation,
    run.access.githubAccountId,
  );
  if (capability !== 'READY') throw capabilityFailure(capability);
  await assertNameFree(run, installation, source.name);
  await run.checkpoint(installation.id, null);
  await run.fenced(
    run.deps.store.persistCreationProgress(run.lease, {
      phase: 'CREATE_DISPATCHED',
    }),
  );
  let outcome: GitHubRepositoryCreateResult;
  try {
    outcome = await run.deps.github.createRepository(run.token, {
      installation,
      githubAccountId: run.access.githubAccountId,
      name: source.name,
      private: source.private,
      description: source.description ?? null,
    });
  } catch {
    throw await markCreationUncertain(run);
  }
  switch (outcome.outcome) {
    case 'created': {
      const receipt = await run.deps.store.recordCreationReceipt(
        run.lease,
        outcome.repository.id,
      );
      if (receipt === 'refused') throw creationUncertain(run);
      return outcome.repository.id;
    }
    case 'refused':
      await undoDispatch(run);
      throw refusalFailure(outcome.reason);
    case 'rejected':
      await undoDispatch(run);
      throw rejectionFailure(outcome.reason);
    case 'ambiguous':
      throw await markCreationUncertain(run);
  }
}
