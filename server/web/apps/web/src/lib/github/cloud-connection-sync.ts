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
  resolveCoreAccountId(userId: number): Promise<string>;
  adoptInstallation(
    coreAccountId: string,
    installationId: string,
    ownerId: string,
    signal: AbortSignal,
  ): Promise<{ projectSourceId: string }>;
  now(): Date;
  readonly adoptionTimeoutMs: number;
}

export type GitHubCloudEvidenceResult =
  | {
      readonly kind: 'evidence';
      readonly evidence: GitHubCloudEvidence;
      readonly githubAccountId: string;
    }
  | { readonly kind: 'not-linked' }
  | { readonly kind: 'credential-expired' }
  | { readonly kind: 'unauthorized'; readonly githubAccountId: string }
  | { readonly kind: 'refresh-rejected'; readonly credentialVersion: string }
  | { readonly kind: 'rate-limited' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'superseded' };

const log = (): ReturnType<typeof loggerFor> =>
  loggerFor('github-cloud-connection');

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
  readonly accountId: string;
}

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

export async function collectGitHubCloudEvidence(
  userId: number,
  deps: GitHubCloudSyncDependencies,
): Promise<GitHubCloudEvidenceResult> {
  const first = await readGitHubCloudCredential(userId, deps);
  if (first.kind !== 'token') return first;
  const read = await readGitHub(first, deps);
  if (read.kind !== 'unauthorized') return read;
  const second = await readGitHubCloudCredential(userId, deps);
  if (second.kind !== 'token') return second;
  if (second.accountId !== first.accountId) return { kind: 'superseded' };
  if (second.accessToken === first.accessToken) return read;
  return readGitHub(second, deps);
}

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

function classifyAdoptionError(error: unknown): GitHubCloudAdoptionOutcome {
  if (error instanceof CoreApiError) return classifyCoreApiError(error);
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

export const GITHUB_CLOUD_ADOPTION_CONCURRENCY = 4;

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
