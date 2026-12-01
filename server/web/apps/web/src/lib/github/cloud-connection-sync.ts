// ---------------------------------------------------------------------------
// "GitHub for cloud" fresh evidence and Core adoption (REG-3020).
//
// No HTTP response formatting and no durable consent decisions here: the
// connection service decides what each outcome means for consent. This module
//   - resolves the user's token and reads `/user` plus the COMPLETE
//     installation list, requiring `/user.id === token.accountId`;
//   - re-reads a possibly rotated credential once before accepting a 401 as
//     final, and never applies an older identity's 401 to a newer account;
//   - adopts only visible, unsuspended, permission-approved installations
//     into Core, a few at a time, checking the operation's generation before
//     each new adoption and persisting each response through the
//     generation-fenced store.
//
// An adoption already sent may still finish in Core after a Disconnect:
// adoption is metadata, not a user grant, and its stale Web response is
// discarded. Nothing here cancels Core work or removes shared Core state.
// Tokens, provider messages and Core bodies are never logged.
// ---------------------------------------------------------------------------

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import {
  GitHubApiError,
  parseGitHubId,
  type GitHubUserInstallation,
} from './app-client';
import type {
  GitHubCloudAdoptionOutcome,
  GitHubCloudConnectionStore,
  GitHubCloudEvidence,
  GitHubCloudOperation,
} from './cloud-connection-store';
import type { GitHubUserTokenResult } from './user-token';

export interface GitHubCloudSyncDependencies {
  readonly store: GitHubCloudConnectionStore;
  getUserToken(userId: number): Promise<GitHubUserTokenResult>;
  getAuthenticatedUser(token: string): Promise<{ id: string; login: string }>;
  listInstallations(token: string): Promise<GitHubUserInstallation[]>;
  /** The user's Core context account (`ensureAccount`), once per operation. */
  resolveCoreAccountId(userId: number): Promise<string>;
  adoptInstallation(
    coreAccountId: string,
    installationId: string,
    ownerId: string,
    signal: AbortSignal,
  ): Promise<{ projectSourceId: string }>;
  now(): Date;
  /** Deadline of one Core adoption request. */
  readonly adoptionTimeoutMs: number;
}

export type GitHubCloudEvidenceResult =
  | {
      readonly kind: 'evidence';
      readonly evidence: GitHubCloudEvidence;
      readonly githubAccountId: string;
    }
  | { readonly kind: 'not-linked' }
  /** Deterministic: the stored credential can no longer be refreshed. */
  | { readonly kind: 'credential-expired' }
  /** A final 401 for the currently linked identity. */
  | { readonly kind: 'unauthorized'; readonly githubAccountId: string }
  /** GitHub rejected the refresh credential; one observation, not proof. */
  | { readonly kind: 'refresh-rejected'; readonly credentialVersion: string }
  | { readonly kind: 'rate-limited' }
  | { readonly kind: 'unavailable' }
  /** The linked identity changed under this operation. */
  | { readonly kind: 'superseded' };

const log = (): ReturnType<typeof loggerFor> =>
  loggerFor('github-cloud-connection');

/** A token resolution that produced no usable credential. */
export type GitHubCloudCredentialFailure = Extract<
  GitHubCloudEvidenceResult,
  {
    kind:
      | 'not-linked'
      | 'credential-expired'
      | 'refresh-rejected'
      | 'unavailable';
  }
>;

function tokenFailure(
  result: Exclude<GitHubUserTokenResult, { ok: true }>,
): GitHubCloudCredentialFailure {
  if (result.reason !== 'unavailable') {
    return result.reason === 'not-linked'
      ? { kind: 'not-linked' }
      : { kind: 'credential-expired' };
  }
  return result.refreshRejected === undefined
    ? { kind: 'unavailable' }
    : {
        kind: 'refresh-rejected',
        credentialVersion: result.refreshRejected.credentialVersion,
      };
}

function githubFailure(
  error: unknown,
  githubAccountId: string,
): GitHubCloudEvidenceResult {
  if (error instanceof GitHubApiError) {
    if (error.kind === 'unauthorized') {
      return { kind: 'unauthorized', githubAccountId };
    }
    if (error.kind === 'rate-limited') return { kind: 'rate-limited' };
    // 403, 5xx, network, malformed or incomplete: never removal, never reauth.
    return { kind: 'unavailable' };
  }
  log().warn('GitHub cloud evidence read failed unexpectedly', {
    code: 'GITHUB_CLOUD_EVIDENCE_UNEXPECTED_ERROR',
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return { kind: 'unavailable' };
}

async function readGitHub(
  token: { readonly accessToken: string; readonly accountId: string },
  deps: GitHubCloudSyncDependencies,
): Promise<GitHubCloudEvidenceResult> {
  try {
    const identity = await deps.getAuthenticatedUser(token.accessToken);
    if (identity.id !== token.accountId) return { kind: 'superseded' };
    const installations = await deps.listInstallations(token.accessToken);
    return {
      kind: 'evidence',
      evidence: { identity, installations },
      githubAccountId: token.accountId,
    };
  } catch (error) {
    return githubFailure(error, token.accountId);
  }
}

export interface GitHubCloudCredential {
  readonly kind: 'token';
  readonly accessToken: string;
  /** The linked GitHub user id (decimal string). */
  readonly accountId: string;
}

/**
 * The user's current GitHub credential through the single accessor. Any
 * successful resolution clears a stored refresh-rejection observation.
 */
export async function readGitHubCloudCredential(
  userId: number,
  deps: GitHubCloudSyncDependencies,
): Promise<GitHubCloudCredential | GitHubCloudCredentialFailure> {
  const result = await deps.getUserToken(userId);
  if (!result.ok) return tokenFailure(result);
  await deps.store.clearRefreshRejection(userId);
  return {
    kind: 'token',
    accessToken: result.accessToken,
    accountId: result.accountId,
  };
}

/**
 * Fresh, complete evidence for the user's currently linked GitHub identity,
 * or the typed reason there is none.
 */
export async function collectGitHubCloudEvidence(
  userId: number,
  deps: GitHubCloudSyncDependencies,
): Promise<GitHubCloudEvidenceResult> {
  const first = await readGitHubCloudCredential(userId, deps);
  if (first.kind !== 'token') return first;
  const read = await readGitHub(first, deps);
  if (read.kind !== 'unauthorized') return read;
  // The token may have been rotated by another request: reread it once.
  const second = await readGitHubCloudCredential(userId, deps);
  if (second.kind !== 'token') return second;
  if (second.accountId !== first.accountId) return { kind: 'superseded' };
  if (second.accessToken === first.accessToken) return read;
  return readGitHub(second, deps);
}

/**
 * Core's explicit refusals of an installation (pinned in Task 7): the HTTP
 * status Core answers with, and the closest unavailable target state the
 * projection shows. A suspended installation is SUSPENDED; one Core cannot
 * find, or that belongs to another App or owner, is not usable for this
 * user at all, which the browser contract can only express as REMOVED.
 */
export const GITHUB_CLOUD_CORE_REFUSALS: ReadonlyMap<
  string,
  { readonly status: number; readonly targetState: 'SUSPENDED' | 'REMOVED' }
> = new Map([
  ['GITHUB_INSTALLATION_NOT_FOUND', { status: 404, targetState: 'REMOVED' }],
  ['GITHUB_INSTALLATION_NOT_ACTIVE', { status: 409, targetState: 'SUSPENDED' }],
  ['GITHUB_INSTALLATION_APP_MISMATCH', { status: 409, targetState: 'REMOVED' }],
  [
    'GITHUB_INSTALLATION_ACCOUNT_MISMATCH',
    { status: 409, targetState: 'REMOVED' },
  ],
]);

const TRANSIENT_ADOPTION_ERRORS: ReadonlySet<string> = new Set([
  'GITHUB_APP_NOT_CONFIGURED',
  'GITHUB_REQUEST_FAILED',
  'CORE_CONTRACT_VIOLATION',
]);

function transient(errorCode: string): GitHubCloudAdoptionOutcome {
  return { kind: 'transient', errorCode };
}

function classifyCoreApiError(error: CoreApiError): GitHubCloudAdoptionOutcome {
  const code = error.code;
  if (code !== undefined) {
    if (GITHUB_CLOUD_CORE_REFUSALS.get(code)?.status === error.status) {
      return { kind: 'unavailable', errorCode: code };
    }
    if (TRANSIENT_ADOPTION_ERRORS.has(code)) return transient(code);
    if (code === 'NOT_FOUND' && error.status === 404) {
      return transient('CORE_ACCOUNT_NOT_FOUND');
    }
  }
  return transient(error.status === 504 ? 'CORE_TIMEOUT' : 'CORE_UNAVAILABLE');
}

/**
 * The persisted outcome of a failed adoption. Only Core's explicit
 * installation refusals clear usable metadata; everything else (Core or
 * GitHub unavailable, timeouts, contract violations, an unknown Core
 * account) is transient and retried on the next explicit verification.
 */
function classifyAdoptionError(error: unknown): GitHubCloudAdoptionOutcome {
  if (error instanceof CoreApiError) return classifyCoreApiError(error);
  // `AbortSignal.timeout` rejects with a DOMException, which is not always an
  // `Error` instance across realms.
  if (
    (error instanceof Error || error instanceof DOMException) &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return transient('CORE_TIMEOUT');
  }
  return transient('CORE_UNAVAILABLE');
}

function isAdoptable(installation: GitHubUserInstallation): boolean {
  return (
    !installation.suspended &&
    installation.permissionsApproved &&
    parseGitHubId(installation.id) === installation.id &&
    parseGitHubId(installation.accountId) === installation.accountId
  );
}

/** One installation to adopt: its id and the GitHub account that owns it. */
interface GitHubCloudAdoptionTarget {
  readonly installationId: string;
  readonly ownerId: string;
}

async function adoptOne(
  coreAccountId: string | null,
  target: GitHubCloudAdoptionTarget,
  deps: GitHubCloudSyncDependencies,
): Promise<GitHubCloudAdoptionOutcome> {
  if (coreAccountId === null) return transient('CORE_ACCOUNT_UNAVAILABLE');
  try {
    const adopted = await deps.adoptInstallation(
      coreAccountId,
      target.installationId,
      target.ownerId,
      AbortSignal.timeout(deps.adoptionTimeoutMs),
    );
    return { kind: 'adopted', projectSourceId: adopted.projectSourceId };
  } catch (error) {
    const outcome = classifyAdoptionError(error);
    log().warn('GitHub cloud installation adoption failed', {
      code: 'GITHUB_CLOUD_ADOPTION_FAILED',
      installationId: target.installationId,
      adoptErrorCode: outcome.kind === 'adopted' ? null : outcome.errorCode,
    });
    return outcome;
  }
}

async function resolveCoreAccount(
  operation: GitHubCloudOperation,
  deps: GitHubCloudSyncDependencies,
): Promise<string | null> {
  try {
    return await deps.resolveCoreAccountId(operation.userId);
  } catch (error) {
    log().warn('GitHub cloud adoption could not resolve the Core account', {
      code: 'GITHUB_CLOUD_CORE_ACCOUNT_UNAVAILABLE',
      userId: operation.userId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

/**
 * At most this many Core adoption requests of one operation run at once, so
 * N installations cost about N / 4 adoption deadlines instead of N.
 */
export const GITHUB_CLOUD_ADOPTION_CONCURRENCY = 4;

/**
 * Adopt the operation's eligible installations into Core, at most
 * `GITHUB_CLOUD_ADOPTION_CONCURRENCY` at a time, each with its own deadline.
 * Every response is persisted through the generation-fenced store as soon as
 * it lands, whatever order Core answers in, so a slow adoption delays none of
 * the others. Returns `superseded` once the operation is no longer current
 * (checked before each adoption is issued, and when a response can no longer
 * be persisted): from then on no new adoption starts, and the fence discards
 * any response still in flight. A failed write stops new adoptions too and is
 * rethrown once the ones in flight settle. Runs once per operation: no
 * retries, so no loop on a failing Core; a later access gate
 * adopts a still-pending target on demand (`adoptGitHubCloudTarget`).
 */
export async function adoptGitHubCloudTargets(
  operation: GitHubCloudOperation,
  evidence: GitHubCloudEvidence,
  deps: GitHubCloudSyncDependencies,
): Promise<'complete' | 'superseded'> {
  const eligible = evidence.installations.filter(isAdoptable);
  if (eligible.length === 0) return 'complete';
  if (!(await deps.store.isCurrent(operation))) return 'superseded';
  const coreAccountId = await resolveCoreAccount(operation, deps);
  const queue = [...eligible];
  let stopped = false;
  let superseded = false;

  /** One lane: takes the next queued installation until none is left. */
  async function adoptQueued(): Promise<void> {
    for (;;) {
      const installation = stopped ? undefined : queue.shift();
      if (installation === undefined) return;
      if (!(await deps.store.isCurrent(operation))) break;
      const target = {
        installationId: installation.id,
        ownerId: installation.accountId,
      };
      const outcome = await adoptOne(coreAccountId, target, deps);
      const recorded = await deps.store.recordAdoption(
        operation,
        target,
        outcome,
        deps.now(),
      );
      if (!recorded) break;
    }
    superseded = true;
    stopped = true;
  }

  const lanes = Array.from(
    { length: Math.min(GITHUB_CLOUD_ADOPTION_CONCURRENCY, eligible.length) },
    async () => {
      try {
        await adoptQueued();
      } catch (error) {
        stopped = true;
        throw error;
      }
    },
  );
  const failure = (await Promise.allSettled(lanes)).find(
    (lane) => lane.status === 'rejected',
  );
  if (failure !== undefined) throw failure.reason;
  return superseded ? 'superseded' : 'complete';
}

/**
 * Adopt one current target on demand, for an access gate that found it still
 * pending for `operation`'s generation, and persist the response through the
 * generation-fenced store. `recorded` is false once the operation is stale:
 * checked before Core is called, and again by the fenced write.
 */
export async function adoptGitHubCloudTarget(
  operation: GitHubCloudOperation,
  target: GitHubCloudAdoptionTarget,
  deps: GitHubCloudSyncDependencies,
): Promise<
  | { readonly recorded: false }
  | { readonly recorded: true; readonly outcome: GitHubCloudAdoptionOutcome }
> {
  if (!(await deps.store.isCurrent(operation))) return { recorded: false };
  const coreAccountId = await resolveCoreAccount(operation, deps);
  const outcome = await adoptOne(coreAccountId, target, deps);
  const recorded = await deps.store.recordAdoption(
    operation,
    target,
    outcome,
    deps.now(),
  );
  return recorded ? { recorded, outcome } : { recorded };
}
