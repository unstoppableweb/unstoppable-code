import { auth } from '@/lib/auth';
import { loggerFor } from '@/lib/logger';
import { parseGitHubId } from './app-client';
import {
  captureGitHubRefresh,
  type GitHubRefreshFailureKind,
} from './user-token-refresh';

export interface GitHubRefreshRejection {
  credentialVersion: string;
}

export type GitHubUserTokenResult =
  | { ok: true; accessToken: string; accountId: string }
  | { ok: false; reason: 'not-linked' | 'reauth-required' }
  | {
      ok: false;
      reason: 'unavailable';
      refreshRejected?: GitHubRefreshRejection;
    };

export interface GitHubStoredAccount {
  id: string | number;
  providerId: string;
  accountId: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  accessToken?: string | null;
  refreshToken?: string | null;
  accessTokenExpiresAt?: Date | string | null;
  refreshTokenExpiresAt?: Date | string | null;
}

export interface GitHubResolvedAccessToken {
  accessToken?: string | null;
  accessTokenExpiresAt?: Date | string | null;
}

export interface GitHubUserTokenDependencies {
  readAccounts(userId: string): Promise<readonly GitHubStoredAccount[]>;
  getAccessToken(
    userId: string,
    accountId: string,
  ): Promise<GitHubResolvedAccessToken>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const GITHUB_TOKEN_REREAD_SCHEDULE_MS = [100, 300, 700, 1_500] as const;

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

  async function reconcile(
    userId: string,
    original: GitHubStoredAccount,
    githubId: string,
    failure: { cause: string; kind: GitHubRefreshFailureKind | null },
  ): Promise<GitHubUserTokenResult> {
    const originalVersion = credentialVersion(original);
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
        return unavailable(userId, 'account-superseded');
      }
      if (sameCredential(current, original)) {
        unchangedAtLastRead =
          originalVersion !== null &&
          credentialVersion(current) === originalVersion;
        continue;
      }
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

export async function getGitHubUserToken(
  userId: number,
): Promise<GitHubUserTokenResult> {
  return resolveGitHubUserToken(userId);
}
