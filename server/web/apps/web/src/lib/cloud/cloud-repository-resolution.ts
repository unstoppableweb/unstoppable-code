// ---------------------------------------------------------------------------
// Repository project provisioning (REG-3021): GitHub identity resolution and
// Create new. Server-only.
//
// Everything here uses the signed-in user's own token (a Core installation
// token never substitutes for the user's authorization) and makes no Core
// call. An existing source resolves to GitHub's stable ids: the picker by the
// repository id it pinned, a URL by owner/name, a created repository by the
// id its POST returned. The identity is accepted only when the stable owner
// id and login match the installation, the user can write, the repository is
// unarchived with a default-branch head, the installation covers it, and
// REG-3020's current target hands back an adopted Core source. With the
// multi-repo creation switch open, a root canopy.json `repos[]` resolves each
// child by the same rules (REG-3023) and composes one snapshot for the root.
//
// Create new sends its single POST only after the durable claim, every
// precondition and CREATE_DISPATCHED are recorded; the receipt is recorded
// before any other await. A lost answer is CREATE_UNCERTAIN: never a second
// POST, never adoption of a same-named repository.
// ---------------------------------------------------------------------------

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

/** `cloud_workspace_repositories.description` column width. */
const DESCRIPTION_COLUMN_MAX_LENGTH = 1024;

/** A repository resolved and validated for one provisioning attempt. */
export interface ResolvedRepository {
  readonly identity: CloudRepositoryResolvedIdentity;
  readonly metadata: CloudWorkspaceRepositoryMetadata;
  /** Each canopy.json child's, in `identity.children` order (REG-3023). */
  readonly childMetadata: readonly CloudWorkspaceRepositoryMetadata[];
  readonly snapshot: CloudManifestSnapshot;
}

/** A canopy.json child resolved like the root, with its own scripts. */
interface ResolvedChild {
  readonly identity: CloudRepositoryChildIdentity;
  readonly metadata: CloudWorkspaceRepositoryMetadata;
  readonly scripts: CloudManifestScripts;
}

type IdentityFields = Omit<CloudRepositoryResolvedIdentity, 'children'>;

/**
 * The GitHub reads and the REG-3020 target a re-verification needs; a
 * provisioning run is one, and so is a combined project's authorization.
 */
export type CloudRepositoryGitHubRun = Pick<
  ProvisioningRun,
  'github' | 'target'
>;

type CreateNewSource = Extract<
  CloudRepositorySourceInput,
  { source: 'create-new' }
>;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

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

/**
 * Whether the installation exposes the repository to this user right now. An
 * all-repositories installation covers every repository its account owns; a
 * selected one is scanned through the same page range as the picker. An
 * incomplete scan cannot prove missing access and stays a setup failure.
 */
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

/**
 * The checks every resolution shares, in the order the user can act on them,
 * ending with REG-3020's current target (its adopted Core source).
 */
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

/** The branch head every read of one repository is pinned to (A4). */
async function readHead(
  run: ProvisioningRun,
  repository: GitHubUserRepository,
  branch: string,
): Promise<string> {
  const head = await run.github((port, token) =>
    port.getBranchHead(token, repository.owner.login, repository.name, branch),
  );
  if (head === null) throw repositoryFailure('cloud-repository-empty');
  // GitHub followed a rename between the two reads: read again later.
  if (head.name !== branch) {
    throw repositoryFailure('cloud-repository-provisioning-failed');
  }
  return head.commitSha;
}

/**
 * The default-branch head and the manifest pinned to it (A4). A multi-repo
 * root (switch open) resolves its children and composes the v2 snapshot.
 */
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

/**
 * The frozen children, built only here: from the composed snapshot's `repos`
 * (same order, `manifestRepoId` = its id), each as resolved on GitHub.
 */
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

/** The identity fields of a repository that passed every check. */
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

/** The installation of a repository's owner, an active one first. */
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

/**
 * One canopy.json child: `GET /repos/{owner}/{repo}` with the user's token,
 * its owner's installation, the root's eligibility rules, its default-branch
 * head and its own manifest there. A repository already mounted (the root's
 * or another child's) is an invalid manifest: one mount per repository.
 */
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

/**
 * Each canopy.json child in manifest order (REG-3023), resolved by the rules
 * the root is, reusing one installation listing. A failure keeps the root's
 * typed code and names the child (`repositoryFullName`).
 */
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

// ---------------------------------------------------------------------------
// Existing sources and a confirmed new repository
// ---------------------------------------------------------------------------

/** A picked repository: by the id and installation the picker pinned. */
export async function resolvePickedRepository(
  run: ProvisioningRun,
  source: Extract<CloudRepositorySourceInput, { source: 'github-picker' }>,
): Promise<ResolvedRepository> {
  const repository = await repositoryById(run, source.providerRepoId);
  const installations = await listInstallations(run);
  const installation = installationById(installations, source.installationId);
  return resolveWith(run, repository, installation, installations);
}

/** A URL: by owner/name, then GitHub's stable ids and its owner's installation. */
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

/** A repository this attempt created: only by the receipt's id. */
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

/**
 * One frozen repository: the same stable id, owner and name (and, before the
 * workspace exists, default branch), installation and adopted source, still
 * writable and covered.
 */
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

/**
 * Resumption of a frozen identity: the same repository (stable id, owner and
 * name), installation and adopted source, still writable and covered, and so
 * is every frozen canopy.json child. A rename, transfer or changed source is
 * identity-changed, never silently a second project. Before the workspace
 * exists the snapshot is read at the frozen default branch and its children
 * must resolve to exactly the frozen ones; afterwards the stored snapshot
 * stands, no manifest is read and each child is re-checked by its id.
 */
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

/** A repository a project already stores, as its row names it. */
export interface CloudStoredRepositoryAccess {
  readonly providerRepoId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly installationId: string;
  readonly coreProjectSourceId: string;
}

/**
 * Fresh authorization for repositories other projects already store (Add
 * repository): each must still be the same repository (stable id, owner and
 * name), writable by this user, unarchived, covered by the stored
 * installation, and that installation's current target must hand back the
 * stored Core source. Only the user's token and the current generation are
 * used, never anything another project recorded. Throws the typed failure,
 * naming the repository.
 */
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

// ---------------------------------------------------------------------------
// Create new
// ---------------------------------------------------------------------------

function capabilityFailure(
  state: Exclude<GitHubRepositoryCreationCapabilityState, 'READY'>,
): CloudRepositoryTypedFailure {
  switch (state) {
    case 'OWNER_MISMATCH':
      return repositoryFailure('cloud-repository-owner-mismatch');
    case 'NEEDS_INSTALL':
      return connectionFailure('github-cloud-needs-install');
    case 'NEEDS_APPROVAL':
      // No dedicated code: the installation does not allow creating here.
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

/**
 * A dispatch with no receipt is uncertain. Recording it is best effort: when
 * this lease is refused, the next holder records the same thing.
 */
export async function markCreationUncertain(
  run: ProvisioningRun,
): Promise<CloudRepositoryError> {
  await run.deps.store.persistCreationProgress(run.lease, {
    phase: 'CREATE_UNCERTAIN',
  });
  return creationUncertain(run);
}

/**
 * Only the lease that saw the definitive answer may return the attempt to
 * ADMITTED; if this lease was refused meanwhile, a later holder marks it
 * uncertain instead (A1).
 */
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
  // A preflight only: it can reject an existing name but never proves the
  // POST is idempotent.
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

/**
 * Create the repository with one POST and return its receipt (GitHub's
 * repository id). Every precondition is checked against fresh installation
 * evidence and the current target first; CREATE_DISPATCHED is fenced and
 * persisted immediately before the POST.
 */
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
    // Not a classified GitHub answer: the request may have been sent.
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
