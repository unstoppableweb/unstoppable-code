// ---------------------------------------------------------------------------
// GitHub user-token accessor (REG-3020).
//
// Better Auth `accounts` is the only credential store and
// `auth.api.getAccessToken` the canonical resolver and writer: this module
// never decrypts, writes or caches tokens. It returns evidence for callers
// (the cloud connection service and the org GitHub connect flow); durable
// connection state is the caller's decision.
//
// GitHub App user tokens expire and their refresh tokens are single use, so a
// refresh can fail because another process (or another pod) refreshed first.
// After a failed refresh the same Better Auth account is reread on a bounded
// schedule; a credential another writer replaced is resolved through Better
// Auth again instead of presenting the old refresh token twice. Only
// deterministic facts about a fresh read (an expired refresh deadline, no
// refresh credential) produce `reauth-required`: a rejected refresh stays
// `unavailable`, because time passing does not prove that no other process is
// mid-refresh. When GitHub explicitly rejected the refresh token and the
// stored credential is still unchanged after the rereads, the result names
// that credential (`refreshRejected.credentialVersion`, no token material) so
// the caller can confirm it with a second, later observation before any
// durable decision.
//
// Same-process callers for one user share one in-flight resolution. That map
// is per process only: it does not coordinate Better Auth's own HTTP
// endpoints or other pods.
// ---------------------------------------------------------------------------

import { auth } from '@/lib/auth';
import { loggerFor } from '@/lib/logger';
import { parseGitHubId } from './app-client';
import {
  captureGitHubRefresh,
  type GitHubRefreshFailureKind,
} from './user-token-refresh';

/** Non-secret identity of the exact stored credential GitHub rejected. */
export interface GitHubRefreshRejection {
  /** `<account row id>:<account updatedAt ISO>`; never token material. */
  credentialVersion: string;
}

export type GitHubUserTokenResult =
  | { ok: true; accessToken: string; accountId: string }
  | { ok: false; reason: 'not-linked' | 'reauth-required' }
  | {
      ok: false;
      reason: 'unavailable';
      /**
       * Present only when GitHub explicitly rejected the presented refresh
       * token and, after the bounded rereads, the stored credential is
       * unchanged (same row id, provider, account id and update time). One
       * observation is not a durable decision: another process may still be
       * persisting a rotation.
       */
      refreshRejected?: GitHubRefreshRejection;
    };

/**
 * The Better Auth `account` fields this accessor compares. Stored token
 * values are opaque (plaintext or ciphertext): they are only checked for
 * presence and compared for change, never decrypted or logged here.
 */
export interface GitHubStoredAccount {
  id: string | number;
  providerId: string;
  /** The provider identity: the GitHub user id as a decimal string. */
  accountId: string;
  createdAt: Date | string;
  /** Changes on every Better Auth write of the row. */
  updatedAt: Date | string;
  accessToken?: string | null;
  refreshToken?: string | null;
  accessTokenExpiresAt?: Date | string | null;
  refreshTokenExpiresAt?: Date | string | null;
}

/** The fields of Better Auth's `getAccessToken` response used here. */
export interface GitHubResolvedAccessToken {
  accessToken?: string | null;
  accessTokenExpiresAt?: Date | string | null;
}

export interface GitHubUserTokenDependencies {
  /** All Better Auth accounts of a user, read through Better Auth. */
  readAccounts(userId: string): Promise<readonly GitHubStoredAccount[]>;
  /**
   * Better Auth's `getAccessToken` for one pinned GitHub account, selected by
   * its Better Auth row id (`Account.id`), not the GitHub account id.
   */
  getAccessToken(
    userId: string,
    accountId: string,
  ): Promise<GitHubResolvedAccessToken>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** Reread offsets, in ms after a failed refresh. */
export const GITHUB_TOKEN_REREAD_SCHEDULE_MS = [100, 300, 700, 1_500] as const;

/** Better Auth 1.7.15 refreshes an access token this close to its expiry. */
const ACCESS_TOKEN_EXPIRY_MARGIN_MS = 5_000;
const GITHUB_PROVIDER_ID = 'github';

type CredentialState = 'usable' | 'refreshable' | 'reauth';

type AccountRead =
  | { kind: 'error' }
  | { kind: 'none' }
  | { kind: 'found'; account: GitHubStoredAccount };

function notLinked(): GitHubUserTokenResult {
  return { ok: false, reason: 'not-linked' };
}

const logger = (): ReturnType<typeof loggerFor> =>
  loggerFor('github-user-token');

function reauthRequired(userId: string, cause: string): GitHubUserTokenResult {
  logger().info('GitHub user token needs reauthorization', {
    code: 'GITHUB_USER_TOKEN_REAUTH_REQUIRED',
    userId,
    cause,
  });
  return { ok: false, reason: 'reauth-required' };
}

function unavailable(
  userId: string,
  cause: string,
  refreshRejected?: GitHubRefreshRejection,
): GitHubUserTokenResult {
  logger().warn('GitHub user token unavailable', {
    code: 'GITHUB_USER_TOKEN_UNAVAILABLE',
    userId,
    cause,
    refreshRejected: refreshRejected !== undefined,
  });
  return refreshRejected === undefined
    ? { ok: false, reason: 'unavailable' }
    : { ok: false, reason: 'unavailable', refreshRejected };
}

function timeOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function hasValue(value: string | null | undefined): boolean {
  return typeof value === 'string' && value !== '';
}

/**
 * The GitHub account Better Auth resolves for this user. With several linked
 * GitHub identities the most recently linked one wins (`createdAt` is stable
 * across refreshes); ties keep Better Auth's order.
 */
function selectGitHubAccount(
  accounts: readonly GitHubStoredAccount[],
): GitHubStoredAccount | null {
  let selected: GitHubStoredAccount | null = null;
  for (const account of accounts) {
    if (account.providerId !== GITHUB_PROVIDER_ID) continue;
    if (
      selected === null ||
      (timeOf(account.createdAt) ?? -Infinity) >
        (timeOf(selected.createdAt) ?? -Infinity)
    ) {
      selected = account;
    }
  }
  return selected;
}

/** Mirrors when Better Auth's `getAccessToken` refreshes, plus deadlines. */
function credentialState(
  account: GitHubStoredAccount,
  now: number,
): CredentialState {
  const accessExpiresAt = timeOf(account.accessTokenExpiresAt);
  const accessExpired =
    accessExpiresAt !== null &&
    accessExpiresAt - now < ACCESS_TOKEN_EXPIRY_MARGIN_MS;
  if (!accessExpired) {
    return hasValue(account.accessToken) ? 'usable' : 'reauth';
  }
  if (!hasValue(account.refreshToken) || refreshDeadlinePassed(account, now)) {
    return 'reauth';
  }
  return 'refreshable';
}

function refreshDeadlinePassed(
  account: GitHubStoredAccount,
  now: number,
): boolean {
  const refreshExpiresAt = timeOf(account.refreshTokenExpiresAt);
  return refreshExpiresAt !== null && refreshExpiresAt <= now;
}

function sameAccount(a: GitHubStoredAccount, b: GitHubStoredAccount): boolean {
  return (
    String(a.id) === String(b.id) &&
    a.providerId === b.providerId &&
    a.accountId === b.accountId
  );
}

/** `<row id>:<updatedAt ISO>`, or null when the update time is unreadable. */
function credentialVersion(account: GitHubStoredAccount): string | null {
  const updatedAt = timeOf(account.updatedAt);
  return updatedAt === null
    ? null
    : `${String(account.id)}:${new Date(updatedAt).toISOString()}`;
}

function sameCredential(
  a: GitHubStoredAccount,
  b: GitHubStoredAccount,
): boolean {
  return (
    (a.accessToken ?? null) === (b.accessToken ?? null) &&
    (a.refreshToken ?? null) === (b.refreshToken ?? null) &&
    timeOf(a.accessTokenExpiresAt) === timeOf(b.accessTokenExpiresAt) &&
    timeOf(a.refreshTokenExpiresAt) === timeOf(b.refreshTokenExpiresAt)
  );
}

/** A non-empty access token that is not already expired, or null. */
function usableAccessToken(
  resolved: GitHubResolvedAccessToken,
  now: number,
): string | null {
  const token = resolved.accessToken;
  if (typeof token !== 'string' || token.trim() === '') return null;
  const expiresAt = timeOf(resolved.accessTokenExpiresAt);
  if (expiresAt !== null && expiresAt - now < ACCESS_TOKEN_EXPIRY_MARGIN_MS) {
    return null;
  }
  return token;
}

function betterAuthDependencies(): GitHubUserTokenDependencies {
  return {
    readAccounts: async (userId) => {
      const context = await auth.$context;
      return context.internalAdapter.findAccounts(userId);
    },
    getAccessToken: (userId, accountId) =>
      auth.api.getAccessToken({ body: { userId, accountId } }),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }),
    now: () => Date.now(),
  };
}

/**
 * Builds a resolver with its own in-flight map. Production code uses
 * {@link getGitHubUserToken}; tests inject dependencies.
 */
export function createGitHubUserTokenResolver(
  overrides: Partial<GitHubUserTokenDependencies> = {},
): (userId: number) => Promise<GitHubUserTokenResult> {
  const deps: GitHubUserTokenDependencies = {
    ...betterAuthDependencies(),
    ...overrides,
  };
  const inFlight = new Map<number, Promise<GitHubUserTokenResult>>();

  async function read(userId: string): Promise<AccountRead> {
    try {
      const account = selectGitHubAccount(await deps.readAccounts(userId));
      return account === null ? { kind: 'none' } : { kind: 'found', account };
    } catch {
      return { kind: 'error' };
    }
  }

  async function resolveThroughBetterAuth(
    userId: string,
    account: GitHubStoredAccount,
    githubId: string,
  ): Promise<{
    result: GitHubUserTokenResult | null;
    failure: string;
    kind: GitHubRefreshFailureKind | null;
  }> {
    const attempt = await captureGitHubRefresh(() =>
      deps.getAccessToken(userId, String(account.id)),
    );
    if (attempt.ok) {
      const token = usableAccessToken(attempt.value, deps.now());
      if (token !== null) {
        return {
          result: { ok: true, accessToken: token, accountId: githubId },
          failure: '',
          kind: null,
        };
      }
      return { result: null, failure: 'token-not-usable', kind: null };
    }
    return {
      result: null,
      failure: `refresh-${attempt.kind}`,
      kind: attempt.kind,
    };
  }

  /**
   * After a failed refresh: reread the same account at the bounded offsets.
   * Never presents the failed refresh token again.
   */
  async function reconcile(
    userId: string,
    original: GitHubStoredAccount,
    githubId: string,
    failure: { cause: string; kind: GitHubRefreshFailureKind | null },
  ): Promise<GitHubUserTokenResult> {
    const originalVersion = credentialVersion(original);
    // Whether the most recent reread saw the presented credential unchanged.
    let unchangedAtLastRead = false;
    let elapsed = 0;
    for (const offset of GITHUB_TOKEN_REREAD_SCHEDULE_MS) {
      await deps.sleep(offset - elapsed);
      elapsed = offset;
      const reread = await read(userId);
      unchangedAtLastRead = false;
      if (reread.kind === 'error') continue;
      if (reread.kind === 'none') return notLinked();
      const current = reread.account;
      if (!sameAccount(current, original)) {
        // A different account generation: the old failure does not apply.
        return unavailable(userId, 'account-superseded');
      }
      if (sameCredential(current, original)) {
        // The token was presented before its deadline; a deadline passing
        // while waiting is left to the next fresh read, not decided here.
        unchangedAtLastRead =
          originalVersion !== null &&
          credentialVersion(current) === originalVersion;
        continue;
      }
      // Another writer replaced the credential.
      const state = credentialState(current, deps.now());
      if (state === 'reauth') {
        return reauthRequired(userId, 'credential-not-refreshable');
      }
      if (state === 'refreshable') {
        return unavailable(userId, 'replacement-needs-refresh');
      }
      const resolved = await resolveThroughBetterAuth(
        userId,
        current,
        githubId,
      );
      return resolved.result ?? unavailable(userId, 'replacement-unresolved');
    }
    const rejectedUnchanged =
      failure.kind === 'credential-rejected' &&
      unchangedAtLastRead &&
      originalVersion !== null;
    return unavailable(
      userId,
      `${failure.cause}-unconfirmed`,
      rejectedUnchanged ? { credentialVersion: originalVersion } : undefined,
    );
  }

  async function resolve(userId: number): Promise<GitHubUserTokenResult> {
    const key = String(userId);
    const initial = await read(key);
    if (initial.kind === 'error') {
      return unavailable(key, 'account-read-failed');
    }
    if (initial.kind === 'none') return notLinked();
    const account = initial.account;
    const githubId = parseGitHubId(account.accountId);
    if (githubId === null || githubId !== account.accountId) {
      return unavailable(key, 'account-identity-invalid');
    }
    const state = credentialState(account, deps.now());
    if (state === 'reauth') {
      return reauthRequired(key, 'credential-not-refreshable');
    }
    const resolved = await resolveThroughBetterAuth(key, account, githubId);
    if (resolved.result !== null) return resolved.result;
    if (state === 'usable') return unavailable(key, resolved.failure);
    return reconcile(key, account, githubId, {
      cause: resolved.failure,
      kind: resolved.kind,
    });
  }

  return (userId: number): Promise<GitHubUserTokenResult> => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return Promise.resolve(notLinked());
    }
    const existing = inFlight.get(userId);
    if (existing) return existing;
    const pending: Promise<GitHubUserTokenResult> = resolve(userId)
      .catch(() => unavailable(String(userId), 'unexpected-error'))
      .finally(() => {
        if (inFlight.get(userId) === pending) inFlight.delete(userId);
      });
    inFlight.set(userId, pending);
    return pending;
  };
}

const resolveGitHubUserToken = createGitHubUserTokenResolver();

/**
 * Current GitHub user access token for a Canopy user, resolved through Better
 * Auth, with evidence when none is available:
 * - `not-linked`: no GitHub account is linked.
 * - `reauth-required`: deterministic: a new access token is needed and the
 *   refresh credential is missing or past its deadline.
 * - `unavailable`: anything uncertain (GitHub/transport failures, crypto or
 *   configuration errors, a rejected refresh that may be a concurrent
 *   single-use race). Never evidence of revoked consent.
 * Not gated by the Cloud Git gate or connection consent.
 */
export async function getGitHubUserToken(
  userId: number,
): Promise<GitHubUserTokenResult> {
  return resolveGitHubUserToken(userId);
}
