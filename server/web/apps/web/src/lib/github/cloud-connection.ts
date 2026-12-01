// ---------------------------------------------------------------------------
// "GitHub for cloud" connection service (REG-3020): public entry points.
//
// Connect, verify, install-callback completion, Disconnect/unlink and the
// access gates for later Cloud Git callers. Every asynchronous write is fenced
// by the connection's operation `generation` (see `cloud-connection-store`),
// so a Connect, sync, callback, Core adoption or 401 that started before a
// newer Disconnect, Connect or GitHub identity can never overwrite it.
//
// - Connect begins (upsert + generation advance) before any network await
//   and keeps existing consent until valid credential evidence arrives; only
//   Connect may turn DISCONNECTED into ACTIVE. Valid evidence also turns
//   NEEDS_REAUTH back into ACTIVE.
// - Targets are published only from a complete, fresh installation list for
//   the token's own identity; eligible ones are then adopted into Core. Only
//   an explicit Connect/reauth may switch the stored GitHub identity; a sync
//   or install callback that verifies another identity aborts non-durably
//   with `github-cloud-needs-reauth`.
// - A refresh credential GitHub rejected can only be replaced by
//   reauthorizing: an explicit Connect answers `next: 'reauth'` at once, and
//   a verify, install callback or access gate answers a non-durable
//   `github-cloud-needs-reauth` (Reconnect). The rejection is only recorded
//   as an observation until the two-observation rule confirms it.
// - Durable NEEDS_REAUTH needs current credential evidence: a final 401 after
//   one reread of a possibly rotated token, a deterministic expiry from the
//   token accessor, or the same rejected refresh credential observed twice at
//   least `GITHUB_CLOUD_REFRESH_REJECTION_CONFIRM_MS` apart. A 403, 429,
//   network error, timeout, provider 5xx or unknown failure never sets it.
// - `getGitHubCloudConnection` is a stored projection, not live authority;
//   callers re-verify the repository and operation-specific permission
//   immediately before issuing any Core grant.
// Tokens, nonces, states and provider messages are never logged.
// ---------------------------------------------------------------------------

import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { ensureAccount } from '@/lib/cloud/cloud-service';
import { loggerFor } from '@/lib/logger';
import {
  getAuthenticatedGitHubUser,
  getGitHubAppSlug,
  GitHubApiError,
  listUserInstallations,
  parseGitHubId,
} from './app-client';
import {
  isGitHubCloudConnectIntent,
  isGitHubCloudContinuationGeneration,
  type GitHubCloudConnectIntent,
  type GitHubCloudConnectResponse,
  type GitHubCloudConnectionDto,
  type GitHubCloudTargetDto,
  type GitHubCloudTargetState,
} from './cloud-connection-contracts';
import {
  GitHubCloudConnectionError,
  type GitHubCloudErrorCode,
} from './cloud-connection-errors';
import {
  createGitHubCloudConnectionStore,
  type GitHubCloudConnectionSnapshot,
  type GitHubCloudEvidence,
  type GitHubCloudOperation,
  type GitHubCloudReauthReason,
  type GitHubCloudTargetRecord,
} from './cloud-connection-store';
import {
  adoptGitHubCloudTarget,
  adoptGitHubCloudTargets,
  collectGitHubCloudEvidence,
  GITHUB_CLOUD_CORE_REFUSALS,
  readGitHubCloudCredential,
  type GitHubCloudEvidenceResult,
  type GitHubCloudSyncDependencies,
} from './cloud-connection-sync';
import {
  createGitHubCloudInstallState,
  hashGitHubCloudInstallNonce,
  matchesGitHubCloudInstallNonce,
  readGitHubCloudInstallState,
  safeGitHubCloudReturnTo,
  type GitHubCloudInstallState,
} from './cloud-install-state';
import { getGitHubUserToken } from './user-token';

/** Minimum time between two observations of one rejected refresh credential. */
export const GITHUB_CLOUD_REFRESH_REJECTION_CONFIRM_MS = 60_000;
/** Deadline of one Core adoption request. */
export const GITHUB_CLOUD_ADOPTION_TIMEOUT_MS = 20_000;
/** Column width of the stored refresh-rejection credential version. */
const CREDENTIAL_VERSION_MAX_LENGTH = 128;

export interface GitHubCloudConnectInput {
  routing: Pick<
    GitHubCloudInstallState,
    'completionOrigin' | 'completionPath' | 'frontendOrigin'
  >;
  returnTo?: unknown;
  intent?: GitHubCloudConnectIntent;
  /** Issued by the Connect that sent this tab to OAuth; absent for a new user action. */
  continuationGeneration?: number;
}

export interface GitHubCloudConnectResult {
  body: GitHubCloudConnectResponse;
  /** `Set-Cookie` value for the install nonce, only with `next: 'install'`. */
  stateCookie?: string;
}

export interface GitHubCloudInstallCallbackInput {
  state: string;
  installationId: string | null;
  setupAction: string | null;
  cookieNonce: string | undefined;
  completionOrigin: string;
  completionPath: string;
}

export interface GitHubCloudInstallCompletion {
  frontendOrigin: string;
  returnTo: string;
  outcome: 'connected' | 'requested';
}

export interface GitHubCloudAccess {
  accessToken: string;
  githubAccountId: string;
  generation: number;
}

export interface GitHubCloudConnectionService {
  getGitHubCloudConnection(userId: number): Promise<GitHubCloudConnectionDto>;
  connectGitHubCloud(
    user: { id: number },
    input: GitHubCloudConnectInput,
  ): Promise<GitHubCloudConnectResult>;
  verifyGitHubCloudInstallations(
    userId: number,
  ): Promise<GitHubCloudConnectionDto>;
  completeGitHubCloudInstall(
    user: { id: number },
    input: GitHubCloudInstallCallbackInput,
  ): Promise<GitHubCloudInstallCompletion>;
  disconnectGitHubCloud(userId: number): Promise<void>;
  markGitHubCloudUnlinked(userId: number): Promise<void>;
  requireGitHubCloudAccess(userId: number): Promise<GitHubCloudAccess>;
  requireGitHubCloudTarget(
    userId: number,
    installationId: string,
    generation: number,
  ): Promise<{ coreProjectSourceId: string }>;
  markGitHubCloudNeedsReauth(
    userId: number,
    generation: number,
    reason: 'github-401' | 'token-refresh-rejected',
  ): Promise<void>;
}

const log = (): ReturnType<typeof loggerFor> =>
  loggerFor('github-cloud-connection');

function fail(code: GitHubCloudErrorCode): GitHubCloudConnectionError {
  return new GitHubCloudConnectionError(code);
}

function canonicalGitHubId(value: string | null): string | null {
  return value !== null && parseGitHubId(value) === value ? value : null;
}

// ---------------------------------------------------------------------------
// Stored projection
// ---------------------------------------------------------------------------

function isAdopted(target: GitHubCloudTargetRecord): boolean {
  return (
    target.adoptedAt !== null &&
    target.coreProjectSourceId !== null &&
    target.adoptErrorCode === null
  );
}

/**
 * GitHub evidence first (removed, suspended, missing App permissions), then
 * Core's explicit refusals, then adoption for this evidence generation. A
 * historical source id alone never makes a target ACTIVE.
 */
function projectTargetState(
  target: GitHubCloudTargetRecord,
): GitHubCloudTargetState {
  if (target.status === 'REMOVED') return 'REMOVED';
  if (target.status === 'SUSPENDED') return 'SUSPENDED';
  const refusal =
    target.adoptErrorCode === null
      ? undefined
      : GITHUB_CLOUD_CORE_REFUSALS.get(target.adoptErrorCode);
  if (refusal !== undefined) return refusal.targetState;
  if (!target.permissionsApproved) return 'NEEDS_APPROVAL';
  return isAdopted(target) ? 'ACTIVE' : 'PENDING_ADOPTION';
}

function currentTargets(
  snapshot: GitHubCloudConnectionSnapshot,
): readonly GitHubCloudTargetRecord[] {
  const { verifiedGeneration } = snapshot.connection;
  return verifiedGeneration === null
    ? []
    : snapshot.targets.filter(
        (target) => target.verificationGeneration === verifiedGeneration,
      );
}

function compareDecimalIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareTargets(
  a: GitHubCloudTargetRecord,
  b: GitHubCloudTargetRecord,
): number {
  const left = a.accountLogin.toLowerCase();
  const right = b.accountLogin.toLowerCase();
  if (left !== right) return left < right ? -1 : 1;
  return compareDecimalIds(a.installationId, b.installationId);
}

function toTargetDto(target: GitHubCloudTargetRecord): GitHubCloudTargetDto {
  return {
    id: target.externalId,
    installationId: target.installationId,
    accountLogin: target.accountLogin,
    accountType: target.accountType === 'USER' ? 'User' : 'Organization',
    repositorySelection:
      target.repositorySelection === 'ALL' ? 'all' : 'selected',
    state: projectTargetState(target),
  };
}

const DISCONNECTED_PROJECTION: Readonly<GitHubCloudConnectionDto> = {
  state: 'DISCONNECTED',
  githubLogin: null,
  verifiedAt: null,
  readyForProjects: false,
  targets: [],
};

/**
 * The browser DTO for stored state. Missing/disconnected consent wins, then
 * NEEDS_REAUTH; otherwise no eligible target (visible, unsuspended, approved,
 * not refused by Core) means NEEDS_INSTALL and at least one means ACTIVE.
 * Ready for projects only with a target adopted for the current evidence.
 */
export function projectGitHubCloudConnection(
  snapshot: GitHubCloudConnectionSnapshot | null,
): GitHubCloudConnectionDto {
  if (snapshot === null || snapshot.connection.status === 'DISCONNECTED') {
    return { ...DISCONNECTED_PROJECTION, targets: [] };
  }
  const { connection } = snapshot;
  const targets = [...currentTargets(snapshot)]
    .sort(compareTargets)
    .map(toTargetDto);
  const identity = {
    githubLogin: connection.githubLogin,
    verifiedAt: connection.verifiedAt?.toISOString() ?? null,
  };
  if (connection.status === 'NEEDS_REAUTH') {
    return {
      state: 'NEEDS_REAUTH',
      ...identity,
      readyForProjects: false,
      targets,
    };
  }
  const eligible = targets.some(
    (target) =>
      target.state === 'ACTIVE' || target.state === 'PENDING_ADOPTION',
  );
  return {
    state: eligible ? 'ACTIVE' : 'NEEDS_INSTALL',
    ...identity,
    readyForProjects: targets.some((target) => target.state === 'ACTIVE'),
    targets,
  };
}

/** Consent that can authorize new work, or the typed reason it cannot. */
function requireConsent(
  snapshot: GitHubCloudConnectionSnapshot | null,
): GitHubCloudConnectionSnapshot {
  if (snapshot === null || snapshot.connection.status === 'DISCONNECTED') {
    throw fail('github-cloud-disconnected');
  }
  if (snapshot.connection.status === 'NEEDS_REAUTH') {
    throw fail('github-cloud-needs-reauth');
  }
  return snapshot;
}

function installUrl(state: string): string {
  return `https://github.com/apps/${getGitHubAppSlug()}/installations/new?state=${encodeURIComponent(
    state,
  )}`;
}

const SETUP_ACTIONS = ['install', 'update', 'request'] as const;
type SetupAction = (typeof SETUP_ACTIONS)[number];

function readSetupAction(value: string | null): SetupAction | null {
  return SETUP_ACTIONS.find((action) => action === value) ?? null;
}

/** Everything about a callback that can be checked before touching the DB. */
function verifyCallbackRequest(
  user: { id: number },
  input: GitHubCloudInstallCallbackInput,
  now: Date,
): {
  state: GitHubCloudInstallState;
  action: SetupAction;
  installationId: string | null;
} {
  const state = readGitHubCloudInstallState(input.state, now);
  const action = readSetupAction(input.setupAction);
  const installationId =
    action === 'request' ? null : canonicalGitHubId(input.installationId);
  if (
    state === null ||
    state.userId !== user.id ||
    state.completionOrigin !== input.completionOrigin ||
    state.completionPath !== input.completionPath ||
    action === null ||
    (action !== 'request' && installationId === null)
  ) {
    throw fail('github-cloud-state-invalid');
  }
  return { state, action, installationId };
}

type CredentialFailure = Exclude<
  GitHubCloudEvidenceResult,
  { kind: 'evidence' }
>;

interface CredentialVerdict {
  /** `link`: no GitHub account is linked; `reauth`: it must be reauthorized. */
  readonly verdict: 'link' | 'reauth';
  /** Whether a durable NEEDS_REAUTH write applied for this generation. */
  readonly applied: boolean;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export function createGitHubCloudConnectionService(
  deps: GitHubCloudSyncDependencies,
): GitHubCloudConnectionService {
  const { store } = deps;

  async function project(userId: number): Promise<GitHubCloudConnectionDto> {
    return projectGitHubCloudConnection(await store.read(userId));
  }

  async function markNeedsReauth(
    fence: { userId: number; generation: number },
    reason: GitHubCloudReauthReason,
    evidence: {
      githubAccountId?: string;
      refreshRejectedCredentialVersion?: string;
    } = {},
  ): Promise<CredentialVerdict> {
    const applied = await store.markNeedsReauth({
      ...fence,
      reason,
      ...evidence,
    });
    if (applied) {
      log().info('GitHub cloud connection needs reauthorization', {
        code: 'GITHUB_CLOUD_NEEDS_REAUTH',
        userId: fence.userId,
        reason,
      });
    }
    return { verdict: 'reauth', applied };
  }

  async function refreshRejectionConfirmed(
    userId: number,
    credentialVersion: string,
  ): Promise<boolean> {
    if (credentialVersion.length > CREDENTIAL_VERSION_MAX_LENGTH) return false;
    const observation = await store.observeRefreshRejection({
      userId,
      credentialVersion,
      now: deps.now(),
      confirmAfterMs: GITHUB_CLOUD_REFRESH_REJECTION_CONFIRM_MS,
    });
    return observation === 'confirmed';
  }

  /**
   * Records an observation of GitHub rejecting the stored refresh credential.
   * Only a confirmed observation (same version, at least the window apart)
   * persists NEEDS_REAUTH; otherwise this returns null.
   */
  async function settleRefreshRejection(
    fence: { userId: number; generation: number },
    credentialVersion: string,
  ): Promise<CredentialVerdict | null> {
    if (!(await refreshRejectionConfirmed(fence.userId, credentialVersion))) {
      return null;
    }
    return markNeedsReauth(fence, 'token-refresh-rejected', {
      refreshRejectedCredentialVersion: credentialVersion,
    });
  }

  /**
   * The durable effect of a credential failure for one fenced operation, or
   * the typed error when it has none (rate limit, outage, superseded, or an
   * unconfirmed refresh rejection: non-durable needs-reauth, so the user is
   * offered Reconnect while consent stays as stored).
   */
  async function settleCredentialFailure(
    fence: { userId: number; generation: number },
    failure: CredentialFailure,
  ): Promise<CredentialVerdict> {
    switch (failure.kind) {
      case 'not-linked':
        return { verdict: 'link', applied: false };
      case 'credential-expired':
        return markNeedsReauth(fence, 'credential-expired');
      case 'unauthorized':
        return markNeedsReauth(fence, 'github-401', {
          githubAccountId: failure.githubAccountId,
        });
      case 'refresh-rejected': {
        const settled = await settleRefreshRejection(
          fence,
          failure.credentialVersion,
        );
        if (settled === null) throw fail('github-cloud-needs-reauth');
        return settled;
      }
      case 'rate-limited':
        throw fail('github-rate-limited');
      case 'unavailable':
        throw fail('github-unavailable');
      case 'superseded':
        throw fail('github-cloud-operation-superseded');
    }
  }

  /**
   * Explicit Connect only: a rejected refresh credential can be replaced only
   * by reauthorizing, so even an unconfirmed observation sends the user
   * through GitHub. The observation is still recorded and the two-observation
   * rule alone decides any durable NEEDS_REAUTH.
   */
  async function settleConnectFailure(
    fence: { userId: number; generation: number },
    failure: CredentialFailure,
  ): Promise<CredentialVerdict> {
    if (failure.kind !== 'refresh-rejected') {
      return settleCredentialFailure(fence, failure);
    }
    return (
      (await settleRefreshRejection(fence, failure.credentialVersion)) ?? {
        verdict: 'reauth',
        applied: false,
      }
    );
  }

  /**
   * Before a sync or install callback publishes: the operation must still be
   * current, and only an explicit Connect/reauth may switch the stored GitHub
   * identity, so another verified identity aborts non-durably. The store
   * enforces the same rule inside the publication transaction.
   */
  async function assertSyncMayPublish(
    operation: GitHubCloudOperation,
    evidence: GitHubCloudEvidence,
  ): Promise<void> {
    const stored = (await store.read(operation.userId))?.connection;
    if (
      stored === undefined ||
      stored.status === 'DISCONNECTED' ||
      stored.generation !== operation.generation
    ) {
      throw fail('github-cloud-operation-superseded');
    }
    if (
      stored.githubAccountId !== null &&
      stored.githubAccountId !== evidence.identity.id
    ) {
      throw fail('github-cloud-needs-reauth');
    }
  }

  async function publishAndAdopt(
    operation: GitHubCloudOperation,
    evidence: GitHubCloudEvidence,
  ): Promise<void> {
    await store.publishEvidence(operation, evidence, deps.now());
    if (
      (await adoptGitHubCloudTargets(operation, evidence, deps)) ===
      'superseded'
    ) {
      throw fail('github-cloud-operation-superseded');
    }
  }

  async function offerInstall(
    userId: number,
    operation: GitHubCloudOperation,
    input: GitHubCloudConnectInput,
    connection: GitHubCloudConnectionDto,
  ): Promise<GitHubCloudConnectResult> {
    const issued = createGitHubCloudInstallState(
      {
        userId,
        generation: operation.generation,
        completionOrigin: input.routing.completionOrigin,
        completionPath: input.routing.completionPath,
        frontendOrigin: input.routing.frontendOrigin,
        returnTo: safeGitHubCloudReturnTo(input.returnTo),
      },
      deps.now(),
    );
    // The nonce cookie is handed out only once its DB state exists.
    await store.savePendingInstall(operation, {
      nonceHash: issued.nonceHash,
      expiresAt: issued.expiresAt,
    });
    return {
      body: {
        connection,
        next: 'install',
        installUrl: installUrl(issued.state),
      },
      stateCookie: issued.cookie,
    };
  }

  return {
    getGitHubCloudConnection: project,

    async connectGitHubCloud(user, input) {
      const intent: unknown = input.intent ?? 'connect';
      if (
        !isGitHubCloudConnectIntent(intent) ||
        (input.continuationGeneration !== undefined &&
          !isGitHubCloudContinuationGeneration(input.continuationGeneration))
      ) {
        throw fail('github-cloud-state-invalid');
      }
      // Begins before any network await: fences every earlier operation.
      const operation = await store.beginConnect(
        user.id,
        input.continuationGeneration,
      );
      const result = await collectGitHubCloudEvidence(user.id, deps);
      if (result.kind !== 'evidence') {
        const { verdict, applied } = await settleConnectFailure(
          operation,
          result,
        );
        // A durable reauth mark advances the fence itself. Never borrow a
        // newer generation from a Disconnect or another operation.
        const continuationGeneration = operation.generation + (applied ? 1 : 0);
        const snapshot = await store.read(user.id);
        if (snapshot?.connection.generation !== continuationGeneration) {
          throw fail('github-cloud-operation-superseded');
        }
        return {
          body: {
            connection: projectGitHubCloudConnection(snapshot),
            next: verdict,
            continuationGeneration,
          },
        };
      }
      await publishAndAdopt(operation, result.evidence);
      const connection = await project(user.id);
      // `identity` ends once the GitHub identity is linked, without the App
      // install step: review approvals need only the linked account.
      if (
        intent === 'identity' ||
        (intent === 'connect' && connection.state !== 'NEEDS_INSTALL')
      ) {
        return { body: { connection, next: 'done' } };
      }
      return offerInstall(user.id, operation, input, connection);
    },

    async verifyGitHubCloudInstallations(userId) {
      const start = await store.beginVerification(userId, deps.now());
      // Disconnected: nothing to verify. Install pending: keep that flow.
      if (start.outcome !== 'started') return project(userId);
      const { operation } = start;
      const result = await collectGitHubCloudEvidence(userId, deps);
      if (result.kind === 'evidence') {
        await assertSyncMayPublish(operation, result.evidence);
        await publishAndAdopt(operation, result.evidence);
        return project(userId);
      }
      const { verdict, applied } = await settleCredentialFailure(
        operation,
        result,
      );
      const settled =
        verdict === 'link'
          ? await store.disconnect(userId, { generation: operation.generation })
          : applied;
      if (!settled) throw fail('github-cloud-operation-superseded');
      return project(userId);
    },

    async completeGitHubCloudInstall(user, input) {
      const { state, action, installationId } = verifyCallbackRequest(
        user,
        input,
        deps.now(),
      );
      const snapshot = await store.read(user.id);
      if (
        !matchesGitHubCloudInstallNonce(
          state,
          input.cookieNonce,
          snapshot?.connection.pendingInstallNonceHash,
        )
      ) {
        throw fail('github-cloud-state-invalid');
      }
      // One claim across pods; from here a failed attempt stays consumed.
      const operation = await store.claimPendingInstall({
        userId: user.id,
        generation: state.generation,
        nonceHash: hashGitHubCloudInstallNonce(state.nonce),
        now: deps.now(),
      });
      if (operation === null) throw fail('github-cloud-state-invalid');
      const landing = {
        frontendOrigin: state.frontendOrigin,
        returnTo: state.returnTo,
      };
      if (action === 'request') return { ...landing, outcome: 'requested' };
      const result = await collectGitHubCloudEvidence(user.id, deps);
      if (result.kind !== 'evidence') {
        const { verdict, applied } = await settleCredentialFailure(
          operation,
          result,
        );
        if (verdict === 'link') throw fail('github-cloud-disconnected');
        throw fail(
          applied
            ? 'github-cloud-needs-reauth'
            : 'github-cloud-operation-superseded',
        );
      }
      await assertSyncMayPublish(operation, result.evidence);
      // The exact requested id must be in the fresh, complete list before
      // any target write or Core call.
      if (
        !result.evidence.installations.some(
          (entry) => entry.id === installationId,
        )
      ) {
        throw fail('github-cloud-installation-not-visible');
      }
      await publishAndAdopt(operation, result.evidence);
      return { ...landing, outcome: 'connected' };
    },

    async disconnectGitHubCloud(userId) {
      await store.disconnect(userId);
    },

    async markGitHubCloudUnlinked(userId) {
      await store.disconnect(userId);
    },

    async requireGitHubCloudAccess(userId) {
      const before = requireConsent(await store.read(userId));
      const credential = await readGitHubCloudCredential(userId, deps);
      if (credential.kind !== 'token') {
        const { verdict } = await settleCredentialFailure(
          { userId, generation: before.connection.generation },
          credential,
        );
        throw fail(
          verdict === 'link'
            ? 'github-cloud-disconnected'
            : 'github-cloud-needs-reauth',
        );
      }
      // Reread after the token: consent, generation and identity now.
      const after = requireConsent(await store.read(userId));
      if (after.connection.githubAccountId !== credential.accountId) {
        throw fail('github-cloud-operation-superseded');
      }
      return {
        accessToken: credential.accessToken,
        githubAccountId: credential.accountId,
        generation: after.connection.generation,
      };
    },

    async requireGitHubCloudTarget(userId, installationId, generation) {
      const snapshot = requireConsent(await store.read(userId));
      if (snapshot.connection.generation !== generation) {
        throw fail('github-cloud-operation-superseded');
      }
      const id = canonicalGitHubId(installationId);
      const target = currentTargets(snapshot).find(
        (candidate) => candidate.installationId === id,
      );
      if (target === undefined) throw fail('github-cloud-needs-install');
      const state = projectTargetState(target);
      if (state === 'ACTIVE' && target.coreProjectSourceId !== null) {
        return { coreProjectSourceId: target.coreProjectSourceId };
      }
      if (state !== 'PENDING_ADOPTION') {
        throw fail('github-cloud-needs-install');
      }
      // Only the published generation can record an adoption; before that,
      // a Core call would be wasted, so keep the retryable answer.
      if (snapshot.connection.verifiedGeneration !== generation) {
        throw fail('github-cloud-adoption-pending');
      }
      // Each verification re-proves adoption and nothing else retries it, so
      // adopt now at the caller's checked generation, never from history.
      const adoption = await adoptGitHubCloudTarget(
        {
          userId,
          connectionId: snapshot.connection.id,
          generation,
          kind: 'sync',
        },
        { installationId: target.installationId, ownerId: target.accountId },
        deps,
      );
      if (!adoption.recorded) throw fail('github-cloud-operation-superseded');
      const { outcome } = adoption;
      if (outcome.kind === 'adopted') {
        return { coreProjectSourceId: outcome.projectSourceId };
      }
      throw fail(
        outcome.kind === 'unavailable'
          ? 'github-cloud-needs-install'
          : 'github-cloud-adoption-pending',
      );
    },

    async markGitHubCloudNeedsReauth(userId, generation, reason) {
      log().info('GitHub cloud credential failure reported', {
        code: 'GITHUB_CLOUD_CREDENTIAL_FAILURE_REPORTED',
        userId,
        reason,
      });
      const fence = { userId, generation };
      const credential = await readGitHubCloudCredential(userId, deps);
      if (credential.kind !== 'token') {
        await settleCredentialFailure(fence, credential).catch(
          (error: unknown) => {
            if (!(error instanceof GitHubCloudConnectionError)) throw error;
          },
        );
        return;
      }
      // Re-check once with the current (possibly rotated) credential: only
      // its own 401 is evidence that consent needs reauthorization.
      try {
        await deps.getAuthenticatedUser(credential.accessToken);
      } catch (error) {
        if (error instanceof GitHubApiError && error.kind === 'unauthorized') {
          await markNeedsReauth(fence, 'github-401', {
            githubAccountId: credential.accountId,
          });
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Default wiring and module-level entry points
// ---------------------------------------------------------------------------

function defaultDependencies(): GitHubCloudSyncDependencies {
  return {
    store: createGitHubCloudConnectionStore(),
    getUserToken: getGitHubUserToken,
    getAuthenticatedUser: getAuthenticatedGitHubUser,
    listInstallations: listUserInstallations,
    async resolveCoreAccountId(userId) {
      return (await ensureAccount(userId)).coreContextAccountId;
    },
    async adoptInstallation(coreAccountId, installationId, ownerId, signal) {
      const adopted = await getCoreFacade().adoptGithubAppInstallation(
        coreAccountId,
        installationId,
        { githubAccountId: ownerId },
        signal,
      );
      return { projectSourceId: adopted.projectSourceId };
    },
    now: () => new Date(),
    adoptionTimeoutMs: GITHUB_CLOUD_ADOPTION_TIMEOUT_MS,
  };
}

let defaultService: GitHubCloudConnectionService | null = null;

function service(): GitHubCloudConnectionService {
  defaultService ??= createGitHubCloudConnectionService(defaultDependencies());
  return defaultService;
}

/** Stored projection for Settings; not live authorization. */
export function getGitHubCloudConnection(
  userId: number,
): Promise<GitHubCloudConnectionDto> {
  return service().getGitHubCloudConnection(userId);
}

/** Explicit Connect (or Install): verify, adopt and say what comes next. */
export function connectGitHubCloud(
  user: { id: number },
  input: GitHubCloudConnectInput,
): Promise<GitHubCloudConnectResult> {
  return service().connectGitHubCloud(user, input);
}

/** Live verification for Settings; keeps an install in progress intact. */
export function verifyGitHubCloudInstallations(
  userId: number,
): Promise<GitHubCloudConnectionDto> {
  return service().verifyGitHubCloudInstallations(userId);
}

/** The personal install callback from the App's Setup URL. */
export function completeGitHubCloudInstall(
  user: { id: number },
  input: GitHubCloudInstallCallbackInput,
): Promise<GitHubCloudInstallCompletion> {
  return service().completeGitHubCloudInstall(user, input);
}

/** Disconnect: blocks new authorization decisions; keeps sign-in and Core. */
export function disconnectGitHubCloud(userId: number): Promise<void> {
  return service().disconnectGitHubCloud(userId);
}

/**
 * The GitHub account was unlinked from the user. Inside an existing account
 * transaction, call the store's `writeGitHubCloudDisconnect(tx, userId)`.
 */
export function markGitHubCloudUnlinked(userId: number): Promise<void> {
  return service().markGitHubCloudUnlinked(userId);
}

/** The user's token for a new authorization decision, with its generation. */
export function requireGitHubCloudAccess(
  userId: number,
): Promise<GitHubCloudAccess> {
  return service().requireGitHubCloudAccess(userId);
}

/** The adopted Core source of one current, eligible installation. */
export function requireGitHubCloudTarget(
  userId: number,
  installationId: string,
  generation: number,
): Promise<{ coreProjectSourceId: string }> {
  return service().requireGitHubCloudTarget(userId, installationId, generation);
}

/**
 * Report a credential failure seen with a `requireGitHubCloudAccess` token.
 * Persists NEEDS_REAUTH (generation-fenced) only when the current credential
 * confirms it.
 */
export function markGitHubCloudNeedsReauth(
  userId: number,
  generation: number,
  reason: 'github-401' | 'token-refresh-rejected',
): Promise<void> {
  return service().markGitHubCloudNeedsReauth(userId, generation, reason);
}
