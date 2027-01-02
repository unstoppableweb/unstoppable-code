import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  cloudProjectDirectoryNames,
  isSameRepository,
  normalizeRepoRemote,
  type CloudProjectBinding,
  type CloudProjectManifest,
  type CloudProjectRepository,
  type RepoFingerprint,
} from '@canopy/protocol/project-identity';
import { isCanopyJsonId } from '@canopy/protocol/canopy-json';
import { slugify, uniqueId } from '@canopy/core-runtime/node/identifiers';
import { ORG_PROJECT_CLAIM_CONFLICT_REASONS } from '@canopy/protocol/org-projects';
import type {
  CloudProjectSetupCatalog,
  CloudProjectSetupCatalogEntry,
  CloudProjectSetupErrorCode,
  CloudProjectSetupOptions,
  CloudProjectSetupProgress,
  CloudProjectSetupRequest,
  CloudProjectSetupResult,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import type {
  WorkspaceCloudBindingCompare,
  WorkspaceCloudBindingSnapshot,
  WorkspaceOwnershipRecordStatus,
} from '../lib/worktree-record-decisions';
import {
  isConflict,
  isProjectGone,
  isProjectRedirected,
  redirectAfter,
  type BindingAccount,
  type CloudProjectBindingFailure,
  type ProjectRedirect,
} from './cloud-project-binding';
import type {
  CloudProjectClaim,
  CloudProjectClaimRequest,
  CloudProjectClient,
} from './cloud-project-client';
import { foldFeed, type FeedFold } from './cloud-project-feed';
import {
  BindingStop,
  createCloudProjectFence,
  type CloudProjectConsent,
  type CloudProjectFence,
  type CloudProjectSessionAccount,
  type FencedCloudProjectClient,
} from './cloud-project-fence';
import {
  parseProjectSetupJournal,
  repositoryPath,
  RESUMABLE_PHASES,
  type ProjectSetupJournal,
  type ProjectSetupPhase,
  type ProjectSetupRepository,
  type SetupClaim,
} from './project-setup-journal';

export type ProjectBindingLookup =
  | { status: 'bound'; workspaceId: string }
  | { status: 'unbound' }
  | { status: 'indeterminate' };

export type WorkspaceRegistration =
  | { status: 'registered'; workspaceId: string }
  | { status: 'identity-in-use' };

type BindingRelease = 'released' | 'not-ours' | 'indeterminate';

export interface ProjectSetupWorkspaces {
  reserveWorkspaceId(
    name: string,
  ): Promise<{ workspaceId: string; release(this: void): void }>;
  boundTo(projectId: string, accountId: string): Promise<ProjectBindingLookup>;
  exists(workspaceId: string): Promise<boolean>;
  binding(
    workspaceId: string,
  ): Promise<Pick<
    WorkspaceCloudBindingSnapshot,
    'owner' | 'cloudBinding'
  > | null>;
  createSingle(input: {
    path: string;
    localWorkspaceId: string;
    name: string;
  }): Promise<WorkspaceRegistration>;
  createMulti(input: {
    path: string;
    localWorkspaceId: string;
    name: string;
    repositories: WorkspaceConfigFile['repos'];
    suppressedRepoIds: string[];
    idempotencyKey: string;
  }): Promise<WorkspaceRegistration>;
  writeBinding(
    workspaceId: string,
    compare: WorkspaceCloudBindingCompare,
  ): Promise<WorkspaceOwnershipRecordStatus>;
}

export interface ProjectSetupDeps extends CloudProjectConsent {
  client: CloudProjectClient;
  account(): Promise<BindingAccount>;
  device(): Promise<{ deviceId: string; installationGeneration: number }>;
  journals: {
    list(): Promise<{
      found: { name: string; value: unknown }[];
      unreadable: string[];
    }>;
    write(journal: ProjectSetupJournal): Promise<void>;
    remove(journalId: string): Promise<void>;
  };
  fs: {
    exists(path: string): Promise<boolean>;
    mkdir(path: string): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    removeOwned(path: string): Promise<void>;
    isGitCheckout(path: string): Promise<boolean>;
    excludeNested(rootPath: string): Promise<void>;
    createInside(root: string, relativePath: string): Promise<boolean>;
    isInside(root: string, relativePath: string | null): Promise<boolean>;
  };
  git: {
    clone(
      url: string,
      destination: string,
      options: { onProgress: (percent: number) => void },
    ): Promise<void>;
    initRoot(path: string, name: string): Promise<void>;
    remote(path: string): Promise<string | null>;
  };
  cloneUrl(fingerprint: RepoFingerprint): Promise<string>;
  cloneFailure(
    url: string,
    error: unknown,
  ): 'needs-credentials' | 'clone-failed';
  workspaces: ProjectSetupWorkspaces;
  defaultDestination(): Promise<string | null>;
  progress(event: CloudProjectSetupProgress): void;
  failure(error: unknown): CloudProjectBindingFailure;
  now(): Date;
  randomUUID(): string;
}

const NESTED_DIRECTORY = 'repos';
const REDIRECTS_MAX = 4;

interface ClaimFate {
  ended: boolean;
  redirect: ProjectRedirect | null;
}

interface SetupSession {
  accountId: string;
  cloud: FencedCloudProjectClient;
}

type ClaimConflict = 'limit' | 'held' | 'fresh-key' | 'refused';

function claimConflict(
  failure: CloudProjectBindingFailure,
): ClaimConflict | null {
  if (!isConflict(failure)) return null;
  switch (failure.reason) {
    case ORG_PROJECT_CLAIM_CONFLICT_REASONS.instanceLimit:
    case ORG_PROJECT_CLAIM_CONFLICT_REASONS.projectInstanceLimit:
    case ORG_PROJECT_CLAIM_CONFLICT_REASONS.claimAliasLimit:
      return 'limit';
    case ORG_PROJECT_CLAIM_CONFLICT_REASONS.checkoutConflict:
      return 'held';
    case ORG_PROJECT_CLAIM_CONFLICT_REASONS.claimInvalid:
    case ORG_PROJECT_CLAIM_CONFLICT_REASONS.idempotencyMismatch:
      return 'fresh-key';
    default:
      return 'refused';
  }
}

type UserStop = 'checkout-changed' | 'workspace-id-in-use';
const USER_STOPS: readonly UserStop[] = [
  'checkout-changed',
  'workspace-id-in-use',
];

function stoppedFor(journal: ProjectSetupJournal): UserStop | null {
  if (journal.phase !== 'failed') return null;
  return USER_STOPS.find((code) => code === journal.errorCode) ?? null;
}

type CheckoutMismatch = 'outside' | 'not-checkout' | 'other-repository';

class SetupStop extends Error {
  constructor(readonly code: CloudProjectSetupErrorCode) {
    super(code);
    this.name = 'SetupStop';
  }
}

function declinedId(
  repository: Pick<CloudProjectRepository, 'sourceKey' | 'repositoryId'>,
): string {
  return repository.sourceKey ?? repository.repositoryId;
}

function declinedIds(journal: ProjectSetupJournal): string[] {
  return journal.declined.map(declinedId);
}

function claimOf(journal: ProjectSetupJournal): SetupClaim {
  return {
    projectId: journal.projectId,
    instanceId: journal.instanceId,
    fencingGeneration: journal.fencingGeneration,
  };
}

function sameClaim(left: SetupClaim, right: SetupClaim): boolean {
  return (
    left.projectId === right.projectId &&
    left.instanceId === right.instanceId &&
    left.fencingGeneration === right.fencingGeneration
  );
}

function holdsBinding(
  journal: ProjectSetupJournal,
  current: Pick<WorkspaceCloudBindingSnapshot, 'owner' | 'cloudBinding'>,
): boolean {
  const binding = current.cloudBinding;
  if (
    current.owner !== undefined ||
    binding === undefined ||
    binding.accountId !== journal.accountId ||
    binding.ownerType !== 'user'
  )
    return false;
  const named: SetupClaim = {
    projectId: binding.projectId,
    instanceId: binding.instanceId,
    fencingGeneration: binding.bindingGeneration,
  };
  return [claimOf(journal), journal.bound, journal.rebinding].some(
    (claim) => claim !== undefined && sameClaim(claim, named),
  );
}

function namesLocalRepositories(
  picked: readonly CloudProjectRepository[],
  nested: readonly CloudProjectRepository[],
): boolean {
  const ids = nested.flatMap((repository) =>
    repository.sourceKey === null ? [] : [repository.sourceKey],
  );
  return (
    picked.every(
      (repository) =>
        repository.sourceKey === null || isCanopyJsonId(repository.sourceKey),
    ) && new Set(ids).size === ids.length
  );
}

const MADE_ID_BASE_LENGTH = 120;

function localRepoIds(
  manifest: CloudProjectManifest,
  nested: readonly CloudProjectRepository[],
  suppressed: readonly string[],
): Map<string, string> {
  const taken = new Set<string>(suppressed);
  for (const repository of manifest.repositories)
    if (repository.sourceKey !== null) taken.add(repository.sourceKey);
  const ids = new Map<string, string>();
  for (const repository of nested) {
    let id = repository.sourceKey;
    if (id === null) {
      const base = slugify(repository.directoryName)
        .slice(0, MADE_ID_BASE_LENGTH)
        .replace(/-+$/, '');
      id = uniqueId(base || 'repo', taken);
      taken.add(id);
    }
    ids.set(repository.repositoryId, id);
  }
  return ids;
}

function sameFingerprint(
  remote: string | null,
  fingerprint: RepoFingerprint,
): boolean {
  return (
    remote !== null &&
    normalizeRepoRemote(remote)?.remoteKey === fingerprint.remoteKey
  );
}

export class CloudProjectSetup {
  private readonly running = new Set<string>();
  private readonly deps: Omit<ProjectSetupDeps, 'client'>;
  private readonly consent: CloudProjectFence;

  constructor({ client, ...deps }: ProjectSetupDeps) {
    this.deps = deps;
    this.consent = createCloudProjectFence(client, deps);
  }

  private open(account: CloudProjectSessionAccount): SetupSession {
    return { accountId: account.accountId, cloud: this.consent.open(account) };
  }

  private failure(error: unknown): CloudProjectBindingFailure {
    return error instanceof BindingStop
      ? { transient: false }
      : this.deps.failure(error);
  }

  async catalog(): Promise<CloudProjectSetupCatalog> {
    const account = await this.deps.account();
    if (!account.ok) return { status: 'unavailable', reason: account.reason };
    if (!account.sharing)
      return { status: 'unavailable', reason: 'sharing-off' };
    let list;
    try {
      list = await this.open(account).cloud.list(await this.deps.device());
    } catch (error) {
      if (error instanceof BindingStop)
        return { status: 'unavailable', reason: 'sharing-off' };
      if (this.failure(error).transient)
        return { status: 'unavailable', reason: 'offline' };
      throw error;
    }
    const journals = await this.readJournals();
    const pending = new Set(journals.map((journal) => journal.projectId));
    const stopped = new Map(
      journals.flatMap((journal) => {
        const code = stoppedFor(journal);
        return code === null ? [] : [[journal.projectId, code] as const];
      }),
    );
    const projects: CloudProjectSetupCatalogEntry[] = [];
    for (const entry of list.projects) {
      if (entry.kind !== 'code') continue;
      const lookup = await this.deps.workspaces.boundTo(
        entry.projectId,
        account.accountId,
      );
      const workspaceId = lookup.status === 'bound' ? lookup.workspaceId : null;
      const decided =
        (entry.instance?.selectedRepositoryIds.length ?? 0) +
        (entry.instance?.dismissedRepositoryIds.length ?? 0);
      const errorCode = stopped.get(entry.projectId);
      projects.push({
        projectId: entry.projectId,
        name: entry.name,
        topology: entry.topology,
        repositoryCount: entry.repositoryCount,
        state:
          errorCode !== undefined
            ? 'needs-attention'
            : pending.has(entry.projectId)
              ? 'setting-up'
              : workspaceId !== null
                ? 'here'
                : 'available',
        ...(errorCode === undefined ? {} : { errorCode }),
        workspaceId,
        offeredRepositoryCount:
          workspaceId !== null && entry.instance !== null
            ? Math.max(0, entry.repositoryCount - decided)
            : 0,
      });
    }
    return { status: 'ok', projects };
  }

  async options(projectId: string): Promise<CloudProjectSetupOptions> {
    const account = await this.deps.account();
    if (!account.ok || !account.sharing)
      return { status: 'unavailable', reason: 'unavailable' };
    let manifest: CloudProjectManifest;
    try {
      manifest = await this.open(account).cloud.manifest(projectId);
    } catch (error) {
      if (error instanceof BindingStop)
        return { status: 'unavailable', reason: 'unavailable' };
      const failure = this.failure(error);
      return {
        status: 'unavailable',
        reason: failure.transient ? 'offline' : 'project-unavailable',
      };
    }
    if (manifest.kind !== 'code' || manifest.repositories.length === 0)
      return { status: 'unavailable', reason: 'project-unavailable' };
    return {
      status: 'ok',
      projectId: manifest.projectId,
      name: manifest.name,
      topology: manifest.topology,
      repositories: manifest.repositories.map((repository) => ({
        repositoryId: repository.repositoryId,
        name: repository.directoryName,
        remoteKey: repository.fingerprint.remoteKey,
        root: repository.repositoryId === manifest.rootRepositoryId,
      })),
      destinationRoot: await this.deps.defaultDestination(),
    };
  }

  async start(
    request: CloudProjectSetupRequest,
  ): Promise<CloudProjectSetupResult> {
    if (this.running.has(request.projectId)) return { ok: false, code: 'busy' };
    this.running.add(request.projectId);
    let journal: ProjectSetupJournal | null = null;
    let session: SetupSession | null = null;
    try {
      const account = await this.deps.account();
      if (!account.ok || !account.sharing) throw new SetupStop('unavailable');
      session = this.open(account);
      if (await this.resumeProject(request.projectId))
        throw new SetupStop('busy');
      journal = await this.prepare(request, session);
      return { ok: true, workspaceId: await this.run(journal, session) };
    } catch (error) {
      const code = this.codeFor(error);
      if (journal !== null && session !== null)
        await this.fail(journal, code, session);
      return { ok: false, code };
    } finally {
      this.running.delete(request.projectId);
    }
  }

  async resumeAll(): Promise<{ unreadable: string[] }> {
    const { journals, unreadable } = await this.journalFiles();
    for (const journal of journals) {
      if (this.running.has(journal.projectId)) continue;
      this.running.add(journal.projectId);
      try {
        await this.resume(journal);
      } catch {
      } finally {
        this.running.delete(journal.projectId);
      }
    }
    return { unreadable };
  }

  private async resumeProject(projectId: string): Promise<boolean> {
    for (const journal of await this.readJournals())
      if (journal.projectId === projectId) await this.resume(journal, true);
    return (await this.readJournals()).some(
      (journal) => journal.projectId === projectId,
    );
  }

  private async readJournals(): Promise<ProjectSetupJournal[]> {
    return (await this.journalFiles()).journals;
  }

  private async journalFiles(): Promise<{
    journals: ProjectSetupJournal[];
    unreadable: string[];
  }> {
    const { found, unreadable } = await this.deps.journals.list();
    const journals: ProjectSetupJournal[] = [];
    const rejected = [...unreadable];
    for (const { name, value } of found) {
      const journal = parseProjectSetupJournal(value);
      if (journal !== null && name === `${journal.journalId}.json`)
        journals.push(journal);
      else rejected.push(name);
    }
    return { journals, unreadable: rejected.sort() };
  }

  private async prepare(
    request: CloudProjectSetupRequest,
    session: SetupSession,
  ): Promise<ProjectSetupJournal> {
    const { accountId } = session;
    await this.requireUnbound(request.projectId, accountId);
    const device = await this.deps.device();
    const manifest = await session.cloud.manifest(request.projectId);
    if (manifest.kind !== 'code') throw new SetupStop('project-unavailable');
    const picked = new Set(request.repositoryIds);
    const repositories = manifest.repositories.filter((repository) =>
      picked.has(repository.repositoryId),
    );
    const root = manifest.repositories.find(
      (repository) => repository.repositoryId === manifest.rootRepositoryId,
    );
    if (
      repositories.length === 0 ||
      repositories.length !== picked.size ||
      (root !== undefined && !picked.has(root.repositoryId)) ||
      (manifest.topology === 'single_repo' && repositories.length !== 1)
    )
      throw new SetupStop('invalid-selection');
    const single = manifest.topology === 'single_repo';
    if (
      !namesLocalRepositories(
        repositories,
        single ? [] : repositories.filter((repository) => repository !== root),
      )
    )
      throw new SetupStop('project-unavailable');
    const folder =
      cloudProjectDirectoryNames([
        {
          preferred: single ? (repositories[0]?.directoryName ?? null) : null,
          fallback: manifest.name,
        },
      ])[0] ?? 'project';
    const finalPath = join(request.destinationRoot, folder);
    if (await this.deps.fs.exists(finalPath))
      throw new SetupStop('destination-exists');

    const listed = (await session.cloud.list(device)).projects.find(
      (entry) => entry.projectId === manifest.projectId,
    );
    if (listed?.instance) {
      await this.requireUnbound(manifest.projectId, accountId);
      await session.cloud
        .detach(listed.instance.instanceId, undefined)
        .catch((): void => {});
    }

    const reservation = await this.deps.workspaces.reserveWorkspaceId(
      manifest.name,
    );
    const localWorkspaceId = reservation.workspaceId;
    try {
      const journalId = this.deps.randomUUID();
      const attemptNonce = this.deps.randomUUID();
      const setupKey = (nonce: string): string =>
        createHash('sha256')
          .update(
            `cloud-project-setup:${accountId}:${device.deviceId}:${manifest.projectId}:${nonce}`,
          )
          .digest('hex');
      const { claim, idempotencyKey } = await this.claimOnce(
        session,
        manifest.projectId,
        {
          deviceId: device.deviceId,
          installationGeneration: device.installationGeneration,
          localWorkspaceId,
        },
        setupKey(attemptNonce),
        () => setupKey(this.deps.randomUUID()),
      );
      const layout: ProjectSetupJournal['root'] = single
        ? 'none'
        : root !== undefined
          ? 'cloned'
          : 'generated';
      const ordered = [
        ...(root === undefined ? [] : [root]),
        ...repositories.filter((repository) => repository !== root),
      ];
      const declined = manifest.repositories
        .filter((repository) => !picked.has(repository.repositoryId))
        .map((repository) => ({
          repositoryId: repository.repositoryId,
          sourceKey: repository.sourceKey,
          fingerprint: repository.fingerprint,
        }));
      const repoIds = localRepoIds(
        manifest,
        layout === 'none'
          ? []
          : ordered.filter((repository) => repository !== root),
        declined.map(declinedId),
      );
      const journal: ProjectSetupJournal = {
        version: 1,
        journalId,
        accountId,
        deviceId: device.deviceId,
        installationGeneration: device.installationGeneration,
        projectId: manifest.projectId,
        projectName: manifest.name,
        topology: manifest.topology,
        repoListSource: manifest.repoListSource,
        manifestRevision: manifest.revision,
        instanceId: claim.instanceId,
        operationId: claim.operationId,
        fencingGeneration: claim.fencingGeneration,
        ...(claim.eventsCursor === undefined
          ? {}
          : { eventsCursor: claim.eventsCursor }),
        attemptNonce,
        idempotencyKey,
        localWorkspaceId,
        destinationRoot: request.destinationRoot,
        finalPath,
        stagingPath: join(
          request.destinationRoot,
          `.canopy-setup-${journalId}`,
        ),
        root: layout,
        repositories: ordered.map((repository): ProjectSetupRepository => ({
          repositoryId: repository.repositoryId,
          fingerprint: repository.fingerprint,
          directoryName: repository.directoryName,
          sourceKey: repository.sourceKey,
          localRepoId: repoIds.get(repository.repositoryId) ?? null,
          relativePath:
            layout === 'none' || repository === root
              ? null
              : join(NESTED_DIRECTORY, repository.directoryName),
          cloned: false,
        })),
        declined,
        phase: 'claimed',
        updatedAt: this.deps.now().toISOString(),
      };
      if (layout !== 'none') journal.suppressed = declinedIds(journal);
      await this.checkpoint(journal, 'claimed');
      return journal;
    } finally {
      reservation.release();
    }
  }

  private async requireUnbound(
    projectId: string,
    accountId: string,
  ): Promise<void> {
    const lookup = await this.deps.workspaces.boundTo(projectId, accountId);
    if (lookup.status === 'bound') throw new SetupStop('already-here');
    if (lookup.status === 'indeterminate') throw new SetupStop('setup-failed');
  }

  private async checkpoint(
    journal: ProjectSetupJournal,
    phase: ProjectSetupPhase,
    errorCode?: CloudProjectSetupErrorCode,
  ): Promise<ProjectSetupJournal> {
    const next: ProjectSetupJournal = {
      ...journal,
      phase,
      ...(errorCode === undefined ? {} : { errorCode }),
      updatedAt: this.deps.now().toISOString(),
    };
    await this.deps.journals.write(next);
    Object.assign(journal, next);
    return journal;
  }

  private report(
    journal: ProjectSetupJournal,
    event: Partial<CloudProjectSetupProgress> = {},
  ): void {
    this.deps.progress({
      projectId: journal.projectId,
      phase: journal.phase,
      state: 'running',
      ...event,
    });
  }

  private async fence(session: SetupSession): Promise<void> {
    await this.consent.require(session.accountId);
  }

  private async run(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<string> {
    await this.deps.fs.mkdir(journal.stagingPath);
    await this.checkpoint(journal, 'cloning');
    if (journal.root === 'generated') {
      await this.requireInside(journal.stagingPath, null);
      await this.deps.git.initRoot(journal.stagingPath, journal.projectName);
    }
    const total = journal.repositories.length;
    for (const [index, repository] of journal.repositories.entries()) {
      this.report(journal, {
        repository: { index, count: total, name: repository.directoryName },
      });
      if (repository.relativePath === null)
        await this.requireInside(journal.stagingPath, null);
      else if (
        !(await this.deps.fs.createInside(
          journal.stagingPath,
          repository.relativePath,
        ))
      )
        throw new SetupStop('checkout-blocked');
      const url = await this.deps.cloneUrl(repository.fingerprint);
      try {
        await this.deps.git.clone(
          url,
          repositoryPath(journal, repository, 'staging'),
          {
            onProgress: (percent): void =>
              this.report(journal, {
                repository: {
                  index,
                  count: total,
                  name: repository.directoryName,
                },
                percent,
              }),
          },
        );
      } catch (error) {
        throw new SetupStop(this.deps.cloneFailure(url, error));
      }
      await this.requireInside(journal.stagingPath, repository.relativePath);
      repository.cloned = true;
      await this.checkpoint(journal, 'cloning');
    }
    const staged = await this.verifyCheckouts(journal, 'staging');
    if (staged !== null)
      throw new SetupStop(
        staged === 'outside' ? 'checkout-blocked' : 'clone-failed',
      );
    if (journal.root === 'cloned')
      await this.deps.fs.excludeNested(journal.stagingPath);
    await this.checkpoint(journal, 'validated');
    if (await this.deps.fs.exists(journal.finalPath))
      throw new SetupStop('destination-exists');
    await this.checkpoint(journal, 'promoted');
    await this.deps.fs.rename(journal.stagingPath, journal.finalPath);
    return this.finish(journal, session);
  }

  private async finish(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<string> {
    if ((await this.verifyCheckouts(journal, 'final')) !== null)
      await this.stopForUser(journal, session, 'checkout-changed');
    if (journal.phase === 'promoted') {
      await this.checkpoint(journal, 'bound');
      this.report(journal);
    }
    if (journal.phase === 'bound') {
      await this.bind(journal, session);
      await this.checkpoint(journal, 'completing');
      this.report(journal);
    }
    await this.complete(journal, session);
    await this.checkpoint(journal, 'done');
    await this.deps.journals.remove(journal.journalId);
    this.deps.progress({
      projectId: journal.projectId,
      phase: 'done',
      state: 'done',
      workspaceId: journal.localWorkspaceId,
    });
    return journal.localWorkspaceId;
  }

  private async requireInside(
    root: string,
    relativePath: string | null,
  ): Promise<void> {
    if (!(await this.deps.fs.isInside(root, relativePath)))
      throw new SetupStop('checkout-blocked');
  }

  private async verifyCheckouts(
    journal: ProjectSetupJournal,
    stage: 'staging' | 'final',
  ): Promise<CheckoutMismatch | null> {
    const base = stage === 'staging' ? journal.stagingPath : journal.finalPath;
    if (journal.root !== 'none') {
      if (!(await this.deps.fs.isInside(base, null))) return 'outside';
      if (!(await this.deps.fs.isGitCheckout(base))) return 'not-checkout';
    }
    for (const repository of journal.repositories) {
      if (!(await this.deps.fs.isInside(base, repository.relativePath)))
        return 'outside';
      const path = repositoryPath(journal, repository, stage);
      if (!(await this.deps.fs.isGitCheckout(path))) return 'not-checkout';
      const remote = await this.deps.git.remote(path);
      if (
        remote !== (await this.deps.cloneUrl(repository.fingerprint)) &&
        !sameFingerprint(remote, repository.fingerprint)
      )
        return 'other-repository';
    }
    return null;
  }

  private async stopForUser(
    journal: ProjectSetupJournal,
    session: SetupSession,
    code: UserStop,
  ): Promise<never> {
    if ((await this.detachBinding(journal, session)) === 'indeterminate')
      throw new SetupStop(code);
    await session.cloud
      .detach(journal.instanceId, journal)
      .catch((): void => {});
    await this.checkpoint(journal, 'failed', code);
    this.deps.progress({
      projectId: journal.projectId,
      phase: 'failed',
      state: 'failed',
      errorCode: code,
    });
    throw new SetupStop(code);
  }

  private async bind(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<void> {
    await this.refreshManifest(journal, session);
    await this.fence(session);
    let registration: WorkspaceRegistration;
    if (journal.root === 'none') {
      registration = await this.deps.workspaces.createSingle({
        path: journal.finalPath,
        localWorkspaceId: journal.localWorkspaceId,
        name: journal.projectName,
      });
    } else {
      if (journal.creation === undefined) {
        journal.creation = {
          path: journal.finalPath,
          localWorkspaceId: journal.localWorkspaceId,
          name: journal.projectName,
          repositories: journal.repositories.flatMap((repository) =>
            repository.localRepoId === null
              ? []
              : [
                  {
                    id: repository.localRepoId,
                    name: repository.directoryName,
                    repoPath: repositoryPath(journal, repository, 'final'),
                  },
                ],
          ),
          suppressedRepoIds: declinedIds(journal),
          idempotencyKey: `cloud-project-setup:${journal.instanceId}:${journal.fencingGeneration}`,
        };
        await this.checkpoint(journal, journal.phase);
      }
      registration = await this.deps.workspaces.createMulti(journal.creation);
    }
    if (
      registration.status === 'identity-in-use' ||
      registration.workspaceId !== journal.localWorkspaceId
    )
      await this.stopForUser(journal, session, 'workspace-id-in-use');
    await this.bindRecord(journal, session);
  }

  private async refreshManifest(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<ReadonlySet<string> | null> {
    let manifest: CloudProjectManifest;
    try {
      manifest = await session.cloud.manifest(journal.projectId);
    } catch (error) {
      if (error instanceof BindingStop) throw error;
      return null;
    }
    const listed = new Set(
      manifest.repositories.map((repository) => repository.repositoryId),
    );
    if (manifest.revision !== journal.manifestRevision) {
      journal.manifestRevision = manifest.revision;
      journal.repoListSource = manifest.repoListSource;
      journal.declined = journal.declined.filter((repository) =>
        listed.has(repository.repositoryId),
      );
      await this.checkpoint(journal, journal.phase);
    }
    return listed;
  }

  private async bindRecord(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<void> {
    const declined = journal.root === 'none' ? null : declinedIds(journal);
    const owned = new Set([
      ...(journal.suppressed ?? []),
      ...(journal.creation?.suppressedRepoIds ?? []),
    ]);
    const eventCursor =
      journal.eventsCursor ?? (await this.claimFate(journal, session)).cursor;
    const binding: CloudProjectBinding & {
      eventCursor?: string;
      name: string;
    } = {
      version: 1,
      projectId: journal.projectId,
      accountId: journal.accountId,
      ownerType: 'user',
      organizationId: null,
      instanceId: journal.instanceId,
      bindingGeneration: journal.fencingGeneration,
      boundAt: this.deps.now().toISOString(),
      manifestRevision: journal.manifestRevision,
      repoListSource: journal.repoListSource,
      name: journal.projectName,
      ...(eventCursor === null ? {} : { eventCursor }),
    };
    await this.fence(session);
    let superseded = false;
    const status = await this.deps.workspaces.writeBinding(
      journal.localWorkspaceId,
      (current) => {
        if (
          current.owner !== undefined ||
          (current.cloudBinding !== undefined &&
            !holdsBinding(journal, current))
        ) {
          superseded = true;
          return null;
        }
        if (declined === null) return { cloudBinding: binding };
        const kept = current.suppressedRepoIds.filter(
          (id) => !owned.has(id) || declined.includes(id),
        );
        return {
          cloudBinding: binding,
          suppressedRepoIds: [
            ...kept,
            ...declined.filter((id) => !kept.includes(id)),
          ],
        };
      },
    );
    if (superseded) return this.superseded(journal);
    if (status !== 'written') throw new SetupStop('setup-failed');
    delete journal.rebinding;
    journal.bound = claimOf(journal);
    if (declined !== null) journal.suppressed = declined;
    await this.checkpoint(journal, journal.phase);
  }

  private async superseded(journal: ProjectSetupJournal): Promise<never> {
    await this.deps.journals.remove(journal.journalId);
    throw new SetupStop('setup-failed');
  }

  private async requireBinding(journal: ProjectSetupJournal): Promise<void> {
    const current = await this.deps.workspaces.binding(
      journal.localWorkspaceId,
    );
    if (current === null || !holdsBinding(journal, current))
      await this.superseded(journal);
  }

  private bindingBehind(journal: ProjectSetupJournal): boolean {
    return (
      journal.rebinding !== undefined ||
      (journal.bound !== undefined &&
        !sameClaim(journal.bound, claimOf(journal)))
    );
  }

  private async complete(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<void> {
    const pending = journal.rebinding;
    if (
      pending !== undefined &&
      pending.instanceId === journal.instanceId &&
      pending.fencingGeneration === journal.fencingGeneration
    ) {
      await this.reclaim(journal, session);
    } else {
      if (this.bindingBehind(journal)) await this.bindRecord(journal, session);
      await this.completeClaim(journal, session);
    }
    try {
      const listed = await this.refreshManifest(journal, session);
      const keep = (repositoryId: string): boolean =>
        listed === null || listed.has(repositoryId);
      const current = await session.cloud.selection(journal.instanceId);
      await session.cloud.updateSelection(journal.instanceId, {
        ...current,
        selectedRepositoryIds: journal.repositories
          .map((repository) => repository.repositoryId)
          .filter(keep),
        dismissedRepositoryIds: journal.declined
          .map((repository) => repository.repositoryId)
          .filter(keep),
      });
    } catch {}
  }

  private async completeClaim(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<void> {
    try {
      await session.cloud.complete(journal.instanceId, journal);
    } catch (error) {
      const failure = this.failure(error);
      if (failure.transient) throw new SetupStop('completion-pending');
      if (isProjectGone(failure)) return this.projectGone(journal, session);
      if (!isConflict(failure)) throw error;
      const fate = await this.claimFate(journal, session);
      if (fate.state.ended) return this.projectGone(journal, session);
      if (!fate.complete) throw new SetupStop('completion-pending');
      await this.reclaim(journal, session);
    }
  }

  private async reclaim(
    journal: ProjectSetupJournal,
    session: SetupSession,
    redirects = 0,
  ): Promise<void> {
    await this.requireBinding(journal);
    let claim: CloudProjectClaim;
    try {
      ({ claim } = await this.claimOnce(
        session,
        journal.projectId,
        {
          deviceId: journal.deviceId,
          installationGeneration: journal.installationGeneration,
          localWorkspaceId: journal.localWorkspaceId,
        },
        createHash('sha256')
          .update(
            `${journal.idempotencyKey}:reclaim:${journal.projectId}:${journal.fencingGeneration}`,
          )
          .digest('hex'),
        () => this.deps.randomUUID(),
      ));
    } catch (error) {
      const failure = this.failure(error);
      if (isProjectGone(failure)) return this.projectGone(journal, session);
      if (isProjectRedirected(failure)) {
        if (redirects >= REDIRECTS_MAX)
          throw new SetupStop('project-unavailable');
        if (!(await this.moveToRedirect(journal, session)))
          return this.projectGone(journal, session);
        return this.reclaim(journal, session, redirects + 1);
      }
      throw error;
    }
    if (claim.state !== 'CLAIMED' && claim.state !== 'READY')
      throw new SetupStop('setup-failed');
    journal.instanceId = claim.instanceId;
    journal.operationId = claim.operationId;
    journal.fencingGeneration = claim.fencingGeneration;
    if (claim.eventsCursor === undefined) delete journal.eventsCursor;
    else journal.eventsCursor = claim.eventsCursor;
    await this.checkpoint(journal, 'completing');
    await this.bindRecord(journal, session);
    if (claim.state === 'CLAIMED')
      await session.cloud.complete(journal.instanceId, journal);
  }

  private async claimOnce(
    session: SetupSession,
    projectId: string,
    checkout: Omit<CloudProjectClaimRequest, 'idempotencyKey'>,
    idempotencyKey: string,
    freshKey: () => string,
  ): Promise<{ claim: CloudProjectClaim; idempotencyKey: string }> {
    const send = async (
      key: string,
    ): Promise<{ claim: CloudProjectClaim; idempotencyKey: string }> => ({
      claim: await session.cloud.claim(projectId, {
        idempotencyKey: key,
        ...checkout,
      }),
      idempotencyKey: key,
    });
    try {
      return await send(idempotencyKey);
    } catch (error) {
      if (claimConflict(this.failure(error)) !== 'fresh-key') throw error;
    }
    return send(freshKey());
  }

  private async claimFate(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<FeedFold<ClaimFate>> {
    const claim = {
      projectId: journal.projectId,
      instanceId: journal.instanceId,
      fencingGeneration: journal.fencingGeneration,
    };
    const carried = journal.claimFeed;
    const fold = await foldFeed<ClaimFate>(
      { ended: false, redirect: null },
      carried !== undefined &&
        carried.projectId === claim.projectId &&
        carried.instanceId === claim.instanceId &&
        carried.fencingGeneration === claim.fencingGeneration
        ? {
            state: { ended: carried.ended, redirect: carried.redirect },
            cursor: carried.cursor,
          }
        : null,
      {
        page: (after) => session.cloud.events(claim.projectId, after),
        step: (fate, event): ClaimFate => {
          if (fate.ended) return fate;
          if (
            event.type === 'deleted' ||
            (event.type === 'instance_detached' &&
              event.instanceId === claim.instanceId &&
              event.fencingGeneration === claim.fencingGeneration)
          )
            return { ...fate, ended: true };
          return {
            ...fate,
            redirect: redirectAfter(event, claim.projectId, fate.redirect),
          };
        },
        refused: (error) => {
          const failure = this.failure(error);
          return failure.status === 400 && failure.code === 'invalid_cursor';
        },
      },
    );
    if (fold.cursor !== null) {
      journal.claimFeed = { ...claim, cursor: fold.cursor, ...fold.state };
      await this.checkpoint(journal, journal.phase);
    }
    return fold;
  }

  private async moveToRedirect(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<boolean> {
    const fate = await this.claimFate(journal, session);
    const { ended, redirect: target } = fate.state;
    if (ended) return false;
    if (!fate.complete) throw new SetupStop('completion-pending');
    if (target?.kind !== 'merged' || target.projectId === journal.projectId)
      throw new SetupStop('project-unavailable');
    const manifest = await session.cloud.manifest(target.projectId);
    if (manifest.kind !== 'code' || manifest.topology !== journal.topology)
      throw new SetupStop('project-unavailable');
    const idOf = (fingerprint: RepoFingerprint): string | undefined =>
      manifest.repositories.find((repository) =>
        isSameRepository(repository.fingerprint, fingerprint),
      )?.repositoryId;
    journal.rebinding ??= {
      projectId: journal.projectId,
      instanceId: journal.instanceId,
      fencingGeneration: journal.fencingGeneration,
    };
    journal.projectId = manifest.projectId;
    journal.manifestRevision = manifest.revision;
    journal.repoListSource = manifest.repoListSource;
    journal.repositories = journal.repositories.map((repository) => ({
      ...repository,
      repositoryId: idOf(repository.fingerprint) ?? repository.repositoryId,
    }));
    journal.declined = journal.declined.flatMap((repository) => {
      const repositoryId =
        repository.fingerprint === undefined
          ? undefined
          : idOf(repository.fingerprint);
      return repositoryId === undefined
        ? []
        : [{ ...repository, repositoryId }];
    });
    await this.checkpoint(journal, journal.phase);
    return true;
  }

  private async projectGone(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<never> {
    if ((await this.detachBinding(journal, session)) !== 'indeterminate')
      await this.deps.journals.remove(journal.journalId);
    throw new SetupStop('project-unavailable');
  }

  private async detachBinding(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<BindingRelease> {
    await this.fence(session);
    const detachedAt = this.deps.now().toISOString();
    const status = await this.deps.workspaces.writeBinding(
      journal.localWorkspaceId,
      (current) =>
        current.cloudBinding !== undefined && holdsBinding(journal, current)
          ? { cloudBinding: { ...current.cloudBinding, detachedAt } }
          : null,
    );
    switch (status) {
      case 'written':
        return 'released';
      case 'declined':
      case 'absent':
        return 'not-ours';
      default:
        return 'indeterminate';
    }
  }

  private async resume(
    journal: ProjectSetupJournal,
    clearStopped = false,
  ): Promise<void> {
    const account = await this.deps.account();
    if (!account.ok || account.accountId !== journal.accountId) return;
    const session = this.open(account);
    if (stoppedFor(journal) !== null && !clearStopped) return;
    if (
      journal.phase === 'done' ||
      journal.phase === 'failed' ||
      journal.phase === 'cancelled'
    ) {
      await this.deps.journals.remove(journal.journalId);
      return;
    }
    if (!RESUMABLE_PHASES.includes(journal.phase)) {
      await this.retire(journal, session);
      return;
    }
    if (journal.phase === 'promoted') {
      const staged = await this.deps.fs.isGitCheckout(journal.stagingPath);
      const promoted = await this.deps.fs.isGitCheckout(journal.finalPath);
      const stagingLeft = await this.deps.fs.exists(journal.stagingPath);
      const finalLeft = await this.deps.fs.exists(journal.finalPath);
      if (staged && !finalLeft)
        await this.deps.fs.rename(journal.stagingPath, journal.finalPath);
      else if (!(promoted && !stagingLeft)) {
        await this.deps.journals.remove(journal.journalId);
        return;
      }
    } else if (!(await this.deps.workspaces.exists(journal.localWorkspaceId))) {
      if (journal.phase === 'completing') {
        await this.deps.journals.remove(journal.journalId);
        return;
      }
    }
    try {
      await this.finish(journal, session);
    } catch (error) {
      if (error instanceof SetupStop && error.code === 'completion-pending')
        return;
      throw error;
    }
  }

  private async retire(
    journal: ProjectSetupJournal,
    session: SetupSession,
  ): Promise<void> {
    await this.deps.fs.removeOwned(journal.stagingPath);
    await session.cloud
      .detach(journal.instanceId, journal)
      .catch((): void => {});
    await this.deps.journals.remove(journal.journalId);
  }

  private async fail(
    journal: ProjectSetupJournal,
    code: CloudProjectSetupErrorCode,
    session: SetupSession,
  ): Promise<void> {
    this.deps.progress({
      projectId: journal.projectId,
      phase: journal.phase,
      state: 'failed',
      errorCode: code,
    });
    if (
      code === 'completion-pending' ||
      stoppedFor(journal) !== null ||
      RESUMABLE_PHASES.includes(journal.phase)
    )
      return;
    await this.retire(journal, session).catch((): void => {});
  }

  private codeFor(error: unknown): CloudProjectSetupErrorCode {
    if (error instanceof SetupStop) return error.code;
    if (error instanceof BindingStop) return 'unavailable';
    const failure = this.failure(error);
    if (failure.transient) return 'offline';
    if (isProjectGone(failure) || isProjectRedirected(failure))
      return 'project-unavailable';
    if (failure.status === 404 && failure.code === undefined)
      return 'unavailable';
    switch (claimConflict(failure)) {
      case 'limit':
        return 'setup-limit';
      case 'held':
        return 'busy';
      default:
        return 'setup-failed';
    }
  }
}
