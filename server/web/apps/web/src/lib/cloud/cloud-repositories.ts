import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import {
  createUserRepository,
  getRepositoryBranchHead,
  getUserRepository,
  getUserRepositoryById,
  listUserInstallationRepositories,
  listUserInstallations,
} from '@/lib/github/app-client';
import {
  markGitHubCloudNeedsReauth,
  requireGitHubCloudAccess,
  requireGitHubCloudTarget,
  type GitHubCloudAccess,
} from '@/lib/github/cloud-connection';
import { loggerFor } from '@/lib/logger';
import { CloudNotFoundError } from './cloud-errors';
import {
  parseCloudManifestSnapshot,
  readCloudChildManifest,
  readCloudManifestSnapshot,
  type CloudManifestSnapshot,
} from './cloud-manifest';
import {
  convergeCoreResources,
  type CoreConvergenceRepository,
  type CoreConvergenceRun,
} from './cloud-repository-convergence';
import {
  isCloudRepositoryErrorCode,
  parseCloudRepositoryCreateRequest,
  type CloudRepositoryCreateRequest,
  type CloudRepositoryFailureCode,
  type CloudWorkspaceRepositoryDto,
} from './cloud-repository-contracts';
import { CloudRepositoryError } from './cloud-repository-errors';
import { fingerprintCloudRepositoryRequest } from './cloud-repository-fingerprint';
import {
  dispatchCreateNew,
  markCreationUncertain,
  resolveCreatedRepository,
  resolvePickedRepository,
  resolveUrlRepository,
  revalidateFrozenRepository,
  type ResolvedRepository,
} from './cloud-repository-resolution';
import {
  CloudRepositoryFenceStop,
  connectionFailure,
  GitHubCredentialRejected,
  isCloudRepositoryTypedFailure,
  namingRepository,
  ProvisioningRun,
  repositoryFailure,
  type CloudRepositoryCoreAccount,
  type CloudRepositoryServiceDependencies,
  type CloudRepositoryUser,
  type CloudRepositoryWorkspacePort,
} from './cloud-repository-run';
import { CloudRepositoryWorkspaceError } from './cloud-repository-workspace-error';
import {
  createCloudRepositoryStore,
  type CloudRepositoryCreationAttemptRecord,
  type CloudRepositoryFencedAttempt,
  type CloudRepositoryFenceRefusal,
  type CloudRepositoryResolvedIdentity,
} from './cloud-repository-store';
import {
  admitCloudOrganizationRepositoryProject,
  CloudAccountProvisioningError,
  CloudOwnerOrganizationNotFoundError,
  ensureAccount,
  getOwnedRepositoryWorkspace,
  loadCloudWorkspaceOwnerOrganizationInstallation,
  persistRepositoryWorkspace,
  type CloudWorkspaceSummary,
} from './cloud-service';

export type CloudRepositoryCreateDisposition =
  | 'created'
  | 'replayed'
  | 'pending';

export interface CloudRepositoryCreateResult {
  workspace: CloudWorkspaceSummary;
  repository: CloudWorkspaceRepositoryDto;
  disposition: CloudRepositoryCreateDisposition;
}

export const CLOUD_REPOSITORY_RETRY_AFTER_SECONDS = 2;

const MAX_REACQUISITIONS = 2;

export {
  CloudRepositoryWorkspaceError,
  isCloudRepositoryWorkspaceError,
} from './cloud-repository-workspace-error';

export interface CloudRepositoryService {
  createRepositoryWorkspace(
    user: CloudRepositoryUser,
    request: CloudRepositoryCreateRequest,
  ): Promise<CloudRepositoryCreateResult>;
  getWorkspaceRepository(
    userId: number,
    workspaceExternalId: string,
  ): Promise<CloudWorkspaceRepositoryDto>;
  retryWorkspaceRepositoryProvisioning(
    userId: number,
    workspaceExternalId: string,
  ): Promise<CloudWorkspaceRepositoryDto>;
}

const log = (): ReturnType<typeof loggerFor> => loggerFor('cloud-repositories');

function idempotencyConflict(): CloudRepositoryError {
  return new CloudRepositoryError('cloud-repository-idempotency-conflict');
}

function creationUncertain(
  request: CloudRepositoryCreateRequest,
): CloudRepositoryError {
  return new CloudRepositoryError('cloud-repository-creation-uncertain', {
    details: { requestId: request.externalId },
  });
}

function provisioningInProgress(
  request: CloudRepositoryCreateRequest,
): CloudRepositoryError {
  return new CloudRepositoryError('cloud-repository-provisioning-in-progress', {
    details: { requestId: request.externalId },
    retryAfterSeconds: CLOUD_REPOSITORY_RETRY_AFTER_SECONDS,
  });
}

function retryNotOffered(
  code: CloudRepositoryFailureCode,
  workspaceId: string,
): CloudRepositoryWorkspaceError {
  return new CloudRepositoryWorkspaceError(
    isCloudRepositoryErrorCode(code)
      ? repositoryFailure(code)
      : connectionFailure(code),
    workspaceId,
  );
}

function surface(error: unknown, workspaceId: string | null): unknown {
  const typed =
    error instanceof GitHubCredentialRejected
      ? connectionFailure('github-cloud-needs-reauth')
      : error;
  return workspaceId !== null && isCloudRepositoryTypedFailure(typed)
    ? new CloudRepositoryWorkspaceError(typed, workspaceId)
    : typed;
}

function reacquirable(refusal: CloudRepositoryFenceRefusal): boolean {
  return refusal === 'authorization-superseded' || refusal === 'lease-expired';
}

const STOP_NOTES: Partial<
  Record<CloudRepositoryFenceRefusal, CloudRepositoryFailureCode>
> = {
  'github-disconnected': 'github-cloud-disconnected',
  'github-needs-reauth': 'github-cloud-needs-reauth',
  'github-identity-changed': 'cloud-repository-identity-changed',
};

type RunOutcome =
  | { readonly kind: 'settled' }
  | { readonly kind: 'complete' }
  | { readonly kind: 'busy' };

function stopFor(
  refusal: CloudRepositoryFenceRefusal,
  request: CloudRepositoryCreateRequest,
): RunOutcome {
  switch (refusal) {
    case 'attempt-complete':
      return { kind: 'complete' };
    case 'lease-superseded':
    case 'lease-expired':
      return { kind: 'busy' };
    case 'attempt-uncertain':
      throw creationUncertain(request);
    case 'authorization-superseded':
      throw connectionFailure('github-cloud-operation-superseded');
    case 'github-disconnected':
      throw connectionFailure('github-cloud-disconnected');
    case 'github-needs-reauth':
      throw connectionFailure('github-cloud-needs-reauth');
    case 'github-identity-changed':
      throw repositoryFailure('cloud-repository-identity-changed');
    case 'workspace-archived':
    case 'workspace-purged':
      throw new CloudNotFoundError('workspace not found');
    case 'attempt-not-found':
    case 'invalid-transition':
      throw new Error(`Repository provisioning refused: ${refusal}`);
  }
}

export async function requireOrganizationInstallation(
  workspaces: Pick<CloudRepositoryWorkspacePort, 'organizationInstallation'>,
  userId: number,
  request: CloudRepositoryCreateRequest,
  installationId?: string,
): Promise<void> {
  const organizationExternalId = request.ownerOrganizationId;
  if (organizationExternalId === null) return;
  const organizationInstallation = await asOrganizationMember(() =>
    workspaces.organizationInstallation(userId, organizationExternalId),
  );
  if (organizationInstallation === null) {
    throw repositoryFailure('cloud-repository-org-github-not-connected');
  }
  if (
    installationId !== undefined &&
    installationId !== organizationInstallation
  ) {
    throw repositoryFailure('cloud-repository-outside-organization');
  }
}

async function requireOrganizationChildren(
  workspaces: Pick<CloudRepositoryWorkspacePort, 'organizationInstallation'>,
  userId: number,
  request: CloudRepositoryCreateRequest,
  identity: CloudRepositoryResolvedIdentity | null | undefined,
): Promise<void> {
  for (const child of identity?.children ?? []) {
    await namingRepository(`${child.ownerLogin}/${child.repoName}`, () =>
      requireOrganizationInstallation(
        workspaces,
        userId,
        request,
        child.installationId,
      ),
    );
  }
}

async function asOrganizationMember<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof CloudOwnerOrganizationNotFoundError) {
      throw repositoryFailure('cloud-repository-forbidden');
    }
    throw error;
  }
}

interface StoredRepository {
  readonly subdirectoryName: string;
  readonly coreProjectId: string | null;
  readonly coreMountId: string | null;
}

interface StoredWorkspace {
  readonly snapshot: CloudManifestSnapshot;
  readonly coreSandboxTemplateId: string | null;
  readonly repositories: readonly StoredRepository[];
}

interface ProvisioningState {
  readonly attempt: CloudRepositoryFencedAttempt;
  readonly stored: StoredWorkspace | null;
}

function readProvisioningState(
  run: ProvisioningRun,
): Promise<ProvisioningState> {
  return run.fenced(
    run.deps.store.runFencedAttemptWrite(
      run.lease,
      async (tx, state): Promise<ProvisioningState> => {
        if (state.workspace === null) {
          return { attempt: state.attempt, stored: null };
        }
        const row = await tx.cloudWorkspace.findUnique({
          where: { id: state.workspace.id },
          select: { repositoryManifestSnapshot: true },
        });
        const repositories = await tx.cloudWorkspaceRepository.findMany({
          where: { cloudWorkspaceId: state.workspace.id },
          orderBy: { ordinal: 'asc' },
          select: {
            ordinal: true,
            subdirectoryName: true,
            coreProjectId: true,
            coreMountId: true,
          },
        });
        const snapshot = parseCloudManifestSnapshot(
          row?.repositoryManifestSnapshot ?? null,
        );
        if (
          snapshot === null ||
          repositories.length === 0 ||
          repositories.some((repository, index) => repository.ordinal !== index)
        ) {
          throw new Error('Stored repository workspace is incomplete');
        }
        return {
          attempt: state.attempt,
          stored: {
            snapshot,
            coreSandboxTemplateId: state.workspace.coreSandboxTemplateId,
            repositories: repositories.map((repository) => ({
              subdirectoryName: repository.subdirectoryName,
              coreProjectId: repository.coreProjectId,
              coreMountId: repository.coreMountId,
            })),
          },
        };
      },
    ),
  );
}

async function markRetryRunning(run: ProvisioningRun): Promise<void> {
  await run.fenced(
    run.deps.store.runFencedAttemptWrite(run.lease, async (tx, state) => {
      if (state.workspace?.repositoryProvisioningState !== 'FAILED') {
        return null;
      }
      await tx.cloudWorkspace.updateMany({
        where: {
          id: state.workspace.id,
          repositoryProvisioningState: 'FAILED',
        },
        data: {
          repositoryProvisioningState: 'PENDING',
          repositoryProvisioningErrorCode: null,
        },
      });
      return null;
    }),
  );
}

async function resolveBeforeWorkspace(
  run: ProvisioningRun,
  attempt: CloudRepositoryFencedAttempt,
): Promise<ResolvedRepository> {
  const source = attempt.request.repository;
  if (
    attempt.phase === 'IDENTITY_RESOLVED' &&
    attempt.resolvedIdentity !== null
  ) {
    const resolved = await revalidateFrozenRepository(
      run,
      attempt.resolvedIdentity,
      { readSnapshot: true },
    );
    if (resolved === null) throw new Error('Frozen snapshot was not read');
    return resolved;
  }
  if (source.source !== 'github-url') {
    await requireOrganizationInstallation(
      run.deps.workspaces,
      run.userId,
      attempt.request,
      source.installationId,
    );
  }
  let resolved: ResolvedRepository;
  if (source.source === 'create-new') {
    if (
      attempt.phase === 'CREATE_DISPATCHED' &&
      attempt.providerRepoId === null
    ) {
      throw await markCreationUncertain(run);
    }
    const providerRepoId =
      attempt.phase === 'CREATE_DISPATCHED' && attempt.providerRepoId !== null
        ? attempt.providerRepoId
        : await dispatchCreateNew(run, source);
    resolved = await resolveCreatedRepository(run, source, providerRepoId);
  } else if (attempt.phase === 'ADMITTED') {
    if (source.source === 'github-picker') {
      resolved = await resolvePickedRepository(run, source);
    } else {
      resolved = await resolveUrlRepository(run, source);
      await requireOrganizationInstallation(
        run.deps.workspaces,
        run.userId,
        attempt.request,
        resolved.identity.installationId,
      );
    }
  } else {
    throw new Error(`Unexpected repository creation phase ${attempt.phase}`);
  }
  await requireOrganizationChildren(
    run.deps.workspaces,
    run.userId,
    attempt.request,
    resolved.identity,
  );
  await run.fenced(
    run.deps.store.persistCreationProgress(run.lease, {
      phase: 'IDENTITY_RESOLVED',
      identity: resolved.identity,
    }),
  );
  return resolved;
}

function convergenceRepositories(
  identity: CloudRepositoryResolvedIdentity,
  stored: StoredWorkspace,
): CoreConvergenceRepository[] {
  const children = identity.children ?? [];
  const snapshotRepos =
    stored.snapshot.schemaVersion === 2 ? stored.snapshot.repos : [];
  if (
    stored.repositories.length !== 1 + children.length ||
    snapshotRepos.length !== children.length ||
    children.some(
      (child, index) => child.manifestRepoId !== snapshotRepos[index].id,
    )
  ) {
    throw new Error('Stored repository workspace is incomplete');
  }
  return [identity, ...children].map((repositoryIdentity, ordinal) => ({
    ordinal,
    identity: repositoryIdentity,
    ...stored.repositories[ordinal],
    setupCommands: ordinal === 0 ? stored.snapshot.setupCommands : [],
    teardownCommands: ordinal === 0 ? stored.snapshot.teardownCommands : [],
  }));
}

async function provision(run: ProvisioningRun): Promise<void> {
  let state = await readProvisioningState(run);
  if (state.stored === null) {
    const resolved = await resolveBeforeWorkspace(run, state.attempt);
    await run.fenced(
      run.deps.workspaces.persist(run.lease, {
        request: run.request,
        snapshot: resolved.snapshot,
        repository: resolved.metadata,
        children: resolved.childMetadata,
      }),
    );
    run.workspaceExists = true;
    state = await readProvisioningState(run);
  } else {
    run.workspaceExists = true;
    await markRetryRunning(run);
    const frozen = state.attempt.resolvedIdentity;
    if (frozen === null) throw new Error('Repository identity is not frozen');
    await revalidateFrozenRepository(run, frozen, { readSnapshot: false });
  }
  const { stored } = state;
  const identity = state.attempt.resolvedIdentity;
  if (stored === null || identity === null) {
    throw new Error('Repository workspace was not persisted');
  }
  const convergence: CoreConvergenceRun = {
    deps: run.deps,
    account: run.account,
    keepAlive: () => run.keepAlive(),
    checkpoint: (installationId, expectedSourceId) =>
      run.checkpoint(installationId, expectedSourceId),
    recordCoreResources: async (resources) => {
      await run.fenced(
        run.deps.store.recordRepositoryCoreResources(run.lease, resources),
      );
    },
  };
  await convergeCoreResources(convergence, {
    workspaceExternalId: run.request.externalId,
    coreSandboxTemplateId: stored.coreSandboxTemplateId,
    repositories: convergenceRepositories(identity, stored),
  });
  await run.fenced(run.deps.store.settleCreationAttempt(run.lease));
}

interface ProvisionInput {
  readonly userId: number;
  readonly request: CloudRepositoryCreateRequest;
  readonly githubAccountId: string;
  readonly access: GitHubCloudAccess;
  readonly account: CloudRepositoryCoreAccount;
  readonly workspaceExists: boolean;
}

function failureCodeOf(error: unknown): CloudRepositoryFailureCode {
  return isCloudRepositoryTypedFailure(error)
    ? error.code
    : 'cloud-repository-provisioning-failed';
}

function outcomeWithoutOwnership(
  refusal: CloudRepositoryFenceRefusal,
): RunOutcome | null {
  switch (refusal) {
    case 'lease-superseded':
    case 'lease-expired':
      return { kind: 'busy' };
    case 'attempt-complete':
      return { kind: 'complete' };
    default:
      return null;
  }
}

async function recordFailure(
  run: ProvisioningRun,
  error: unknown,
): Promise<RunOutcome | null> {
  const { store, connection } = run.deps;
  if (error instanceof CloudAccountProvisioningError) {
    await store.releaseCreationLease(run.lease);
    return null;
  }
  const code = failureCodeOf(error);
  if (code === 'cloud-repository-creation-uncertain') return null;
  let superseded: RunOutcome | null = null;
  try {
    const failed = await store.failCreationAttempt(run.lease, code);
    if (failed.kind === 'refused') {
      superseded = outcomeWithoutOwnership(failed.refusal);
      await store.releaseCreationLease(run.lease, code);
    }
    if (error instanceof GitHubCredentialRejected) {
      await connection.markGitHubCloudNeedsReauth(
        run.userId,
        run.access.generation,
        'github-401',
      );
    }
  } catch (secondary) {
    log().warn('cloud repository failure could not be recorded', {
      workspaceExternalId: run.request.externalId,
      code,
      errorName: secondary instanceof Error ? secondary.name : 'NonError',
    });
  }
  if (!isCloudRepositoryTypedFailure(error)) {
    log().warn('cloud repository provisioning failed unexpectedly', {
      workspaceExternalId: run.request.externalId,
      errorName: error instanceof Error ? error.name : 'NonError',
    });
  }
  return superseded;
}

async function stopRun(
  run: ProvisioningRun,
  refusal: CloudRepositoryFenceRefusal,
): Promise<void> {
  const note = STOP_NOTES[refusal];
  const own =
    note !== undefined ||
    refusal === 'workspace-archived' ||
    refusal === 'workspace-purged';
  if (own) await run.deps.store.releaseCreationLease(run.lease, note);
}

type RoundResult =
  | RunOutcome
  | { readonly kind: 'refused'; readonly refusal: CloudRepositoryFenceRefusal };

async function provisionRound(
  deps: CloudRepositoryServiceDependencies,
  input: ProvisionInput,
  access: GitHubCloudAccess,
  presence: { exists: boolean },
): Promise<RoundResult> {
  const acquired = await deps.store.acquireCreationLease({
    userId: input.userId,
    externalId: input.request.externalId,
    githubAccountId: access.githubAccountId,
    generation: access.generation,
  });
  if (acquired.kind !== 'acquired') {
    return acquired.kind === 'busy' ? { kind: 'busy' } : acquired;
  }
  const run = new ProvisioningRun({
    deps,
    userId: input.userId,
    request: input.request,
    access,
    account: input.account,
    lease: acquired.lease,
    workspaceExists: presence.exists,
  });
  try {
    await provision(run);
    return { kind: 'settled' };
  } catch (error) {
    presence.exists = run.workspaceExists;
    if (!(error instanceof CloudRepositoryFenceStop)) {
      const superseded = await recordFailure(run, error);
      if (superseded !== null) return superseded;
      throw error;
    }
    if (reacquirable(error.refusal)) {
      await deps.store.releaseCreationLease(run.lease);
    } else {
      await stopRun(run, error.refusal);
    }
    return { kind: 'refused', refusal: error.refusal };
  }
}

async function provisionRounds(
  deps: CloudRepositoryServiceDependencies,
  input: ProvisionInput,
  presence: { exists: boolean },
): Promise<RunOutcome> {
  let { access } = input;
  for (let round = 0; ; round += 1) {
    if (access.githubAccountId !== input.githubAccountId) {
      throw repositoryFailure('cloud-repository-identity-changed');
    }
    const result = await provisionRound(deps, input, access, presence);
    if (result.kind !== 'refused') return result;
    if (!reacquirable(result.refusal) || round >= MAX_REACQUISITIONS) {
      return stopFor(result.refusal, input.request);
    }
    access = await deps.connection.requireGitHubCloudAccess(input.userId);
  }
}

async function provisionWithLease(
  deps: CloudRepositoryServiceDependencies,
  input: ProvisionInput,
): Promise<RunOutcome> {
  const presence = { exists: input.workspaceExists };
  try {
    return await provisionRounds(deps, input, presence);
  } catch (error) {
    throw surface(error, presence.exists ? input.request.externalId : null);
  }
}

export function createCloudRepositoryService(
  deps: CloudRepositoryServiceDependencies,
): CloudRepositoryService {
  const { store, connection, workspaces } = deps;

  async function readRepository(
    userId: number,
    workspaceExternalId: string,
  ): Promise<{
    readonly workspace: CloudWorkspaceSummary;
    readonly repository: CloudWorkspaceRepositoryDto;
  }> {
    const owned = await workspaces.read(userId, workspaceExternalId);
    if (owned.repository === null) {
      throw new Error('Stored repository workspace fails its contract');
    }
    return { workspace: owned.workspace, repository: owned.repository };
  }

  async function result(
    userId: number,
    request: CloudRepositoryCreateRequest,
    disposition: CloudRepositoryCreateDisposition,
  ): Promise<CloudRepositoryCreateResult> {
    return {
      ...(await readRepository(userId, request.externalId)),
      disposition,
    };
  }

  async function busyAnswer(
    userId: number,
    request: CloudRepositoryCreateRequest,
  ): Promise<CloudRepositoryCreateResult> {
    const current = await store.readCreationAttemptByWorkspace(
      userId,
      request.externalId,
    );
    if (current?.workspace?.lifecycle !== 'active') {
      throw provisioningInProgress(request);
    }
    return result(userId, request, 'pending');
  }

  async function admit(
    user: CloudRepositoryUser,
    input: CloudRepositoryCreateRequest,
  ): Promise<CloudRepositoryCreateRequest> {
    if (user.isAnonymous || !isCloudGitEnabled()) {
      throw repositoryFailure('cloud-repository-disabled');
    }
    const parsed = parseCloudRepositoryCreateRequest(input);
    if (!parsed.ok) throw new CloudRepositoryError(parsed.code);
    return parsed.request;
  }

  async function existingAttempt(
    userId: number,
    request: CloudRepositoryCreateRequest,
  ): Promise<CloudRepositoryCreationAttemptRecord | null> {
    const prior = await store.readCreationAttemptByWorkspace(
      userId,
      request.externalId,
    );
    if (
      prior !== null &&
      (prior.requestFingerprint !==
        fingerprintCloudRepositoryRequest(request) ||
        prior.workspace?.lifecycle !== 'active')
    ) {
      throw idempotencyConflict();
    }
    return prior;
  }

  async function authorize(
    userId: number,
    expectedGitHubAccountId: string | null,
    workspaceId: string | null,
  ): Promise<GitHubCloudAccess> {
    try {
      const access = await connection.requireGitHubCloudAccess(userId);
      if (
        expectedGitHubAccountId !== null &&
        access.githubAccountId !== expectedGitHubAccountId
      ) {
        throw repositoryFailure('cloud-repository-identity-changed');
      }
      return access;
    } catch (error) {
      throw surface(error, workspaceId);
    }
  }

  async function claim(
    userId: number,
    request: CloudRepositoryCreateRequest,
    access: GitHubCloudAccess,
  ): Promise<CloudRepositoryCreationAttemptRecord> {
    const claimed = await store.claimCreationAttempt({
      userId,
      request,
      githubAccountId: access.githubAccountId,
    });
    if (claimed.kind === 'idempotency-conflict') throw idempotencyConflict();
    const { attempt } = claimed;
    if (
      attempt.workspaceRemoved ||
      (attempt.workspace !== null && attempt.workspace.lifecycle !== 'active')
    ) {
      throw idempotencyConflict();
    }
    if (attempt.phase === 'CREATE_UNCERTAIN') throw creationUncertain(request);
    return attempt;
  }

  async function answer(
    userId: number,
    request: CloudRepositoryCreateRequest,
    outcome: RunOutcome,
  ): Promise<CloudRepositoryCreateResult> {
    switch (outcome.kind) {
      case 'settled':
        return result(userId, request, 'created');
      case 'complete':
        return result(userId, request, 'replayed');
      case 'busy':
        return busyAnswer(userId, request);
    }
  }

  return {
    async createRepositoryWorkspace(user, input) {
      const request = await admit(user, input);
      const prior = await existingAttempt(user.id, request);
      if (prior?.phase === 'COMPLETE') {
        return result(user.id, request, 'replayed');
      }
      const organizationExternalId = request.ownerOrganizationId;
      if (organizationExternalId !== null) {
        const { repository } = request;
        await asOrganizationMember(() =>
          workspaces.admitOrganizationProject(
            user.id,
            organizationExternalId,
            request.externalId,
            repository.source === 'github-picker'
              ? repository.providerRepoId
              : null,
          ),
        );
      }
      await requireOrganizationInstallation(
        workspaces,
        user.id,
        request,
        prior?.resolvedIdentity?.installationId,
      );
      await requireOrganizationChildren(
        workspaces,
        user.id,
        request,
        prior?.resolvedIdentity,
      );
      const access = await authorize(
        user.id,
        prior?.githubAccountId ?? null,
        prior === null ? null : request.externalId,
      );
      const account = await workspaces.ensureAccount(user.id);
      const attempt = await claim(user.id, request, access);
      if (attempt.phase === 'COMPLETE') {
        return result(user.id, request, 'replayed');
      }
      const outcome = await provisionWithLease(deps, {
        userId: user.id,
        request,
        githubAccountId: attempt.githubAccountId,
        access,
        account,
        workspaceExists: attempt.workspace !== null,
      });
      return answer(user.id, request, outcome);
    },

    async getWorkspaceRepository(userId, workspaceExternalId) {
      return (await readRepository(userId, workspaceExternalId)).repository;
    },

    async retryWorkspaceRepositoryProvisioning(userId, workspaceExternalId) {
      const owned = await workspaces.read(userId, workspaceExternalId);
      if (owned.repository?.provisioning.state === 'READY') {
        return owned.repository;
      }
      const stored = owned.repository?.provisioning;
      if (
        stored?.state === 'FAILED' &&
        !stored.retryable &&
        stored.errorCode !== null
      ) {
        throw retryNotOffered(stored.errorCode, owned.workspace.externalId);
      }
      const attempt = await store.readCreationAttemptByWorkspace(
        userId,
        workspaceExternalId,
      );
      if (attempt === null) {
        throw new Error('Repository workspace has no creation attempt');
      }
      if (attempt.phase !== 'COMPLETE') {
        const { request } = attempt;
        await requireOrganizationInstallation(
          workspaces,
          userId,
          request,
          attempt.resolvedIdentity?.installationId,
        );
        await requireOrganizationChildren(
          workspaces,
          userId,
          request,
          attempt.resolvedIdentity,
        );
        const access = await authorize(
          userId,
          attempt.githubAccountId,
          request.externalId,
        );
        await provisionWithLease(deps, {
          userId,
          request,
          githubAccountId: attempt.githubAccountId,
          access,
          account: await workspaces.ensureAccount(userId),
          workspaceExists: true,
        });
      }
      return (await readRepository(userId, workspaceExternalId)).repository;
    },
  };
}

function defaultDependencies(): CloudRepositoryServiceDependencies {
  const store = createCloudRepositoryStore();
  return {
    github: {
      listInstallations: listUserInstallations,
      getRepository: getUserRepository,
      getRepositoryById: getUserRepositoryById,
      listInstallationRepositories: listUserInstallationRepositories,
      getBranchHead: getRepositoryBranchHead,
      readManifest: readCloudManifestSnapshot,
      readChildManifest: readCloudChildManifest,
      createRepository: createUserRepository,
    },
    connection: {
      requireGitHubCloudAccess,
      requireGitHubCloudTarget,
      markGitHubCloudNeedsReauth,
    },
    core: getCoreFacade(),
    store,
    workspaces: {
      ensureAccount,
      persist: (lease, input) =>
        persistRepositoryWorkspace(lease, input, { store }),
      read: (userId, workspaceExternalId) =>
        getOwnedRepositoryWorkspace(userId, workspaceExternalId),
      organizationInstallation: loadCloudWorkspaceOwnerOrganizationInstallation,
      admitOrganizationProject: admitCloudOrganizationRepositoryProject,
    },
    now: () => new Date(),
  };
}

let defaultService: CloudRepositoryService | null = null;

function service(): CloudRepositoryService {
  defaultService ??= createCloudRepositoryService(defaultDependencies());
  return defaultService;
}

export function createRepositoryWorkspace(
  user: CloudRepositoryUser,
  request: CloudRepositoryCreateRequest,
): Promise<CloudRepositoryCreateResult> {
  return service().createRepositoryWorkspace(user, request);
}

export function getWorkspaceRepository(
  userId: number,
  workspaceExternalId: string,
): Promise<CloudWorkspaceRepositoryDto> {
  return service().getWorkspaceRepository(userId, workspaceExternalId);
}

export function retryWorkspaceRepositoryProvisioning(
  userId: number,
  workspaceExternalId: string,
): Promise<CloudWorkspaceRepositoryDto> {
  return service().retryWorkspaceRepositoryProvisioning(
    userId,
    workspaceExternalId,
  );
}
