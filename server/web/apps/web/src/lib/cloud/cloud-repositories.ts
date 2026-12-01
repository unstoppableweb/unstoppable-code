// ---------------------------------------------------------------------------
// Repository-backed cloud project creation (REG-3021): retry-safe
// orchestration. Server-only.
//
// One durable request per client key. Admission (signed-in, non-guest,
// Cloud Git, strict request, and for an organization owner its Teams plan,
// the member's project limit and its GitHub connection) happens before any
// effect; the request is
// claimed (A1) before any GitHub POST; a completed request is replayed from
// storage without provider or Core calls. New work and resumption run under
// one fenced lease bound to REG-3020's current authorization generation:
//
//   ADMITTED ── picker/URL resolve ──────────────┐
//      └─ Create new: CREATE_DISPATCHED, 1 POST, receipt ─┤
//   IDENTITY_RESOLVED (identity frozen) ─ manifest snapshot at the head
//   WORKSPACE_CREATED (A6: workspace + repository + snapshot, atomically)
//      └─ Core project → template r1 → mount → setup/teardown → verify
//   COMPLETE (READY, revision 1)
//
// A multi-repo root (REG-3023, creation switch open) freezes each resolved
// canopy.json child with the root, stores one repository row each, and
// converges a Core project and a mount per row; only the root mount runs the
// snapshot's composed commands.
//
// Every resumption re-verifies the same GitHub identity, installation, Core
// source and write access, and replays the stored snapshot (never the
// branch). A sync that advanced the generation is re-verified and the lease
// reacquired a bounded number of times; a different identity, Disconnect,
// archive, purge or takeover stops the run without publishing anything. No
// sandbox, VM, session, clone or script runs at any point.
// ---------------------------------------------------------------------------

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

/**
 * - created: this request published READY (201). Usually it also inserted the
 *   workspace; a resumed request that finishes the setup another response
 *   lost is `created` too, since this call did the work.
 * - replayed: the same request had already completed; nothing was redone (200).
 * - pending: the workspace exists and another holder is setting it up (202
 *   with Retry-After). A failure after the row exists is an error carrying
 *   `details.workspaceId` (`CloudRepositoryWorkspaceError`), not a disposition.
 */
export type CloudRepositoryCreateDisposition =
  | 'created'
  | 'replayed'
  | 'pending';

export interface CloudRepositoryCreateResult {
  workspace: CloudWorkspaceSummary;
  repository: CloudWorkspaceRepositoryDto;
  disposition: CloudRepositoryCreateDisposition;
}

/**
 * The `Retry-After` for busy setup: 503 before the workspace exists, 202 for a
 * PENDING workspace (creation or Retry setup). Short on purpose: the holder is
 * normally a few calls from done, and its lease bounds a dead one at 60 s.
 */
export const CLOUD_REPOSITORY_RETRY_AFTER_SECONDS = 2;

/** Re-verifications after a sync or lapse moved authorization under a run. */
const MAX_REACQUISITIONS = 2;

export {
  CloudRepositoryWorkspaceError,
  isCloudRepositoryWorkspaceError,
} from './cloud-repository-workspace-error';

export interface CloudRepositoryService {
  /**
   * Create (or replay, or resume) the repository project a request describes.
   * Throws `CloudRepositoryError` / `GitHubCloudConnectionError` before the
   * workspace exists, `CloudRepositoryWorkspaceError` after it does,
   * `CloudAccountProvisioningError` (503) while the Core account settles and
   * `CloudNotFoundError` when the project was archived or purged meanwhile.
   */
  createRepositoryWorkspace(
    user: CloudRepositoryUser,
    request: CloudRepositoryCreateRequest,
  ): Promise<CloudRepositoryCreateResult>;
  /** The stored repository DTO; no GitHub token or Core call needed. */
  getWorkspaceRepository(
    userId: number,
    workspaceExternalId: string,
  ): Promise<CloudWorkspaceRepositoryDto>;
  /**
   * Resume setup of an owned PENDING or FAILED project from its stored
   * attempt and snapshot (never client-supplied ids); a READY project is
   * returned unchanged. A PENDING answer means another holder is running.
   */
  retryWorkspaceRepositoryProvisioning(
    userId: number,
    workspaceExternalId: string,
  ): Promise<CloudWorkspaceRepositoryDto>;
}

const log = (): ReturnType<typeof loggerFor> => loggerFor('cloud-repositories');

// ---------------------------------------------------------------------------
// Typed answers
// ---------------------------------------------------------------------------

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

/**
 * Retry setup asked for a FAILED project whose stored failure a retry cannot
 * repair (`CLOUD_REPOSITORY_RETRY_SETUP_OFFERED` is false: a different
 * repository, a conflicting cloud setup, a frozen manifest). Answered with
 * that stored failure and the project id, before any authorization or write.
 */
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

/** Wraps a typed failure with the project id once the row exists. */
function surface(error: unknown, workspaceId: string | null): unknown {
  const typed =
    error instanceof GitHubCredentialRejected
      ? connectionFailure('github-cloud-needs-reauth')
      : error;
  return workspaceId !== null && isCloudRepositoryTypedFailure(typed)
    ? new CloudRepositoryWorkspaceError(typed, workspaceId)
    : typed;
}

/** Refusals another attempt at the lease may cure (with fresh authorization). */
function reacquirable(refusal: CloudRepositoryFenceRefusal): boolean {
  return refusal === 'authorization-superseded' || refusal === 'lease-expired';
}

/** Why a holder stopped, noted on the attempt when the lease is still its own. */
const STOP_NOTES: Partial<
  Record<CloudRepositoryFenceRefusal, CloudRepositoryFailureCode>
> = {
  'github-disconnected': 'github-cloud-disconnected',
  'github-needs-reauth': 'github-cloud-needs-reauth',
  'github-identity-changed': 'cloud-repository-identity-changed',
};

type RunOutcome =
  /** This run published READY. */
  | { readonly kind: 'settled' }
  /** The request had completed (here or by a takeover). */
  | { readonly kind: 'complete' }
  /** Another holder owns the lease. */
  | { readonly kind: 'busy' };

/** The outcome or typed error for a refusal that ends this request. */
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

/**
 * An organization-owned request must use the organization's own GitHub
 * installation (REG-3091): the member's connection sees that installation
 * too, and the usual installation checks then prove the repository is in it.
 * No ACTIVE organization connection is `cloud-repository-org-github-not-connected`;
 * a different `installationId` is `cloud-repository-outside-organization`.
 * Omit `installationId` to check the connection only. A Personal request is
 * never checked. Read fresh on every call, never stored.
 */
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

/**
 * REG-3091 for each canopy.json child of a frozen or resolved identity
 * (REG-3023): every child, like the root, must be in the organization's
 * installation; a failure names the child.
 */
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

/** A call for a member: one who left after admission is the typed 403. */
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

// ---------------------------------------------------------------------------
// One run under one lease
// ---------------------------------------------------------------------------

interface StoredRepository {
  readonly subdirectoryName: string;
  readonly coreProjectId: string | null;
  readonly coreMountId: string | null;
}

interface StoredWorkspace {
  readonly snapshot: CloudManifestSnapshot;
  readonly coreSandboxTemplateId: string | null;
  /** Every repository row in ordinal order (0 is the root). */
  readonly repositories: readonly StoredRepository[];
}

interface ProvisioningState {
  readonly attempt: CloudRepositoryFencedAttempt;
  readonly stored: StoredWorkspace | null;
}

/** The attempt and its workspace's stored ids and snapshot, under the fence. */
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

/**
 * A retry of a FAILED project shows PENDING while it runs; settle or fail
 * publishes the outcome. Fenced like every other publication.
 */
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

/** From the claim to a frozen identity and a validated snapshot. */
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
  // Before any GitHub call for a picked or new repository; a URL's
  // installation is known only once it resolves.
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
      // Dispatched under an earlier lease and never answered: uncertain.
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

/**
 * The rows convergence works on, in ordinal order: the root and each frozen
 * canopy.json child. A single repository reads only a v1 snapshot and a
 * multi-repo root only the v2 snapshot listing exactly its frozen children,
 * with one row each; anything else is not this project's state.
 */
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
  // Only the root mount carries commands: the snapshot's, already composed.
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
    // Same identity, installation, source and access; the snapshot stands.
    await revalidateFrozenRepository(run, frozen, { readSnapshot: false });
  }
  const { stored } = state;
  const identity = state.attempt.resolvedIdentity;
  if (stored === null || identity === null) {
    throw new Error('Repository workspace was not persisted');
  }
  // The creation lease fences every Core id this run records.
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

// ---------------------------------------------------------------------------
// The lease loop
// ---------------------------------------------------------------------------

interface ProvisionInput {
  readonly userId: number;
  readonly request: CloudRepositoryCreateRequest;
  /** The GitHub identity the request was admitted for. */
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

/**
 * What a holder answers instead of its own error when its FAILED write was
 * refused because it no longer owns the attempt: another holder took the
 * lease over, its lease ran out, or the attempt completed meanwhile. Its
 * error is then not the project's state (the replacement may well be
 * succeeding), so it answers exactly as the lease check does (`stopFor`):
 * busy (the pending project) or the completed request. Every other refusal
 * (Disconnect, reauth, identity or authorization change, archive, purge)
 * keeps the typed answer.
 */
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

/**
 * Record why a run failed: FAILED (and the code) under the full fence when
 * its authorization still holds, otherwise only a note on the attempt. A 401
 * is then reported to REG-3020 with the generation the token belonged to.
 * Never for an uncertain Create new (already recorded as such). Returns the
 * outcome to answer instead of the error when this holder turned out not to
 * own the attempt any more ({@link outcomeWithoutOwnership}); null when the
 * error stands.
 */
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
  /** The lease was refused or lost for this reason; the loop decides. */
  | { readonly kind: 'refused'; readonly refusal: CloudRepositoryFenceRefusal };

/** Acquire the lease and run once; typed failures are recorded and rethrown. */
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
      // A holder that lost the attempt answers its current state, not its
      // own failure (which it could not publish).
      const superseded = await recordFailure(run, error);
      if (superseded !== null) return superseded;
      throw error;
    }
    if (reacquirable(error.refusal)) {
      // Step aside so a fresh authorization can take the lease at once.
      await deps.store.releaseCreationLease(run.lease);
    } else {
      await stopRun(run, error.refusal);
    }
    return { kind: 'refused', refusal: error.refusal };
  }
}

/**
 * Rounds of lease acquisition. A sync or a lapse that moved authorization
 * under a run is re-verified with `requireGitHubCloudAccess` (same GitHub
 * identity only) and the lease reacquired, a bounded number of times.
 */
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

/** The lease loop; typed failures are wrapped once the workspace exists. */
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

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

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

  /**
   * The request's attempt when its project exists, read before any GitHub
   * call: changed input, or a project no longer active, is the fixed
   * conflict (never a recreation under the old key).
   */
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

  /**
   * Fresh REG-3020 authorization for new work, for the identity the request
   * was admitted with when there is one.
   */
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

  /** The durable claim, refusing what must never be resumed. */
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
      // Never recreate an archived, purged or removed project under its key.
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
      // A completed request is replayed from storage: no GitHub, Core or
      // connection call.
      const prior = await existingAttempt(user.id, request);
      if (prior?.phase === 'COMPLETE') {
        return result(user.id, request, 'replayed');
      }
      // An organization without Teams, at the member's project limit, with
      // the member's copy of a picked repository, or without a GitHub
      // connection, before any new attempt row; a resumed attempt's frozen
      // installation must still be the org's, as on Retry setup. The insert
      // re-checks the limit and the copy for every source.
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
        // The UI offers Retry setup only when it can help; refuse the rest
        // here too rather than re-running a deterministic failure.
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
        // Scope comes from the stored attempt only, never from the client.
        const { request } = attempt;
        // An organization's project is re-checked on every retry (REG-3091),
        // including that its frozen installation is still the org's.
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

// ---------------------------------------------------------------------------
// Default wiring and module-level entry points
// ---------------------------------------------------------------------------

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

/** See `CloudRepositoryService.createRepositoryWorkspace`. */
export function createRepositoryWorkspace(
  user: CloudRepositoryUser,
  request: CloudRepositoryCreateRequest,
): Promise<CloudRepositoryCreateResult> {
  return service().createRepositoryWorkspace(user, request);
}

/** See `CloudRepositoryService.getWorkspaceRepository`. */
export function getWorkspaceRepository(
  userId: number,
  workspaceExternalId: string,
): Promise<CloudWorkspaceRepositoryDto> {
  return service().getWorkspaceRepository(userId, workspaceExternalId);
}

/** See `CloudRepositoryService.retryWorkspaceRepositoryProvisioning`. */
export function retryWorkspaceRepositoryProvisioning(
  userId: number,
  workspaceExternalId: string,
): Promise<CloudWorkspaceRepositoryDto> {
  return service().retryWorkspaceRepositoryProvisioning(
    userId,
    workspaceExternalId,
  );
}
