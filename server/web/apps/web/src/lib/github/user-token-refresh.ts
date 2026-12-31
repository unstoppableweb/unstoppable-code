import { AsyncLocalStorage } from 'node:async_hooks';
import type { GithubOptions } from '@better-auth/core/social-providers';
import { loggerFor } from '@/lib/logger';

export type GitHubRefreshAccessToken = NonNullable<
  GithubOptions['refreshAccessToken']
>;
type GitHubRefreshTokens = Awaited<ReturnType<GitHubRefreshAccessToken>>;

export type GitHubRefreshFailureKind =
  | 'credential-rejected'
  | 'transient'
  | 'unknown';

export type GitHubRefreshCapture<T> =
  | { ok: true; value: T }
  | { ok: false; kind: GitHubRefreshFailureKind };

export interface GitHubRefreshClientConfig {
  clientId: string | undefined;
  clientSecret: string | undefined;
}

export const GITHUB_OAUTH_TOKEN_URL =
  'https://github.com/login/oauth/access_token';

export const GITHUB_REFRESH_TIMEOUT_MS = 10_000;

export const GITHUB_REFRESH_FAILED = 'GITHUB_REFRESH_FAILED';

const GITHUB_REJECTED_REFRESH_ERRORS: ReadonlySet<string> = new Set([
  'bad_refresh_token',
]);

interface RefreshCaptureStore {
  kind: GitHubRefreshFailureKind | null;
}

const refreshCapture = new AsyncLocalStorage<RefreshCaptureStore>();

class GitHubRefreshFailure extends Error {
  readonly kind: GitHubRefreshFailureKind;
  readonly status: number | undefined;

  constructor(kind: GitHubRefreshFailureKind, status?: number) {
    super(GITHUB_REFRESH_FAILED);
    this.name = 'GitHubRefreshFailure';
    this.kind = kind;
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function positiveSeconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function optionalString(
  value: unknown,
  options: { nonEmpty: boolean },
): { valid: boolean; value: string | undefined } {
  if (!present(value)) return { valid: true, value: undefined };
  if (typeof value !== 'string') return { valid: false, value: undefined };
  if (options.nonEmpty && value.trim() === '') {
    return { valid: false, value: undefined };
  }
  return { valid: true, value };
}

function readRefreshTokens(payload: unknown): GitHubRefreshTokens | null {
  if (!isRecord(payload)) return null;
  const accessToken = payload.access_token;
  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    return null;
  }
  const refreshToken = optionalString(payload.refresh_token, {
    nonEmpty: true,
  });
  const tokenType = optionalString(payload.token_type, { nonEmpty: false });
  const scope = optionalString(payload.scope, { nonEmpty: false });
  const expiresIn = positiveSeconds(payload.expires_in);
  const refreshExpiresIn = present(payload.refresh_token_expires_in)
    ? positiveSeconds(payload.refresh_token_expires_in)
    : undefined;
  if (
    !refreshToken.valid ||
    !tokenType.valid ||
    !scope.valid ||
    expiresIn === null ||
    refreshExpiresIn === null
  ) {
    return null;
  }
  if (refreshToken.value !== undefined && refreshExpiresIn === undefined) {
    return null;
  }
  const now = Date.now();
  const scopes = (scope.value ?? '')
    .split(/[\s,]+/)
    .filter((entry) => entry !== '');
  return {
    tokenType: tokenType.value,
    accessToken,
    refreshToken: refreshToken.value,
    accessTokenExpiresAt: new Date(now + expiresIn * 1000),
    refreshTokenExpiresAt:
      refreshExpiresIn === undefined
        ? undefined
        : new Date(now + refreshExpiresIn * 1000),
    scopes: scopes.length > 0 ? scopes : undefined,
  };
}

function classifyErrorPayload(
  payload: unknown,
  status: number,
): GitHubRefreshFailure | null {
  if (!isRecord(payload) || !('error' in payload)) return null;
  const code = payload.error;
  const explicitStatus = status === 200 || (status >= 400 && status < 500);
  if (
    typeof code === 'string' &&
    GITHUB_REJECTED_REFRESH_ERRORS.has(code) &&
    explicitStatus
  ) {
    return new GitHubRefreshFailure('credential-rejected', status);
  }
  return new GitHubRefreshFailure('unknown', status);
}

async function requestGitHubRefresh(
  refreshToken: string,
  config: GitHubRefreshClientConfig,
): Promise<GitHubRefreshTokens> {
  const clientId = config.clientId?.trim();
  const clientSecret = config.clientSecret?.trim();
  if (!clientId || !clientSecret || refreshToken.trim() === '') {
    throw new GitHubRefreshFailure('unknown');
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_REFRESH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(GITHUB_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      throw new GitHubRefreshFailure('transient');
    }

    const status = response.status;
    if (status === 403 || status === 429 || status >= 500) {
      void response.body?.cancel().catch((): undefined => undefined);
      throw new GitHubRefreshFailure('transient', status);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new GitHubRefreshFailure(
        controller.signal.aborted ? 'transient' : 'unknown',
        status,
      );
    }

    const rejected = classifyErrorPayload(payload, status);
    if (rejected) throw rejected;
    if (!response.ok) throw new GitHubRefreshFailure('unknown', status);
    const tokens = readRefreshTokens(payload);
    if (!tokens) throw new GitHubRefreshFailure('unknown', status);
    return tokens;
  } finally {
    clearTimeout(timer);
  }
}

export function createGitHubRefreshAccessToken(
  config: GitHubRefreshClientConfig,
): GitHubRefreshAccessToken {
  return async (refreshToken) => {
    try {
      return await requestGitHubRefresh(refreshToken, config);
    } catch (error) {
      const failure =
        error instanceof GitHubRefreshFailure
          ? error
          : new GitHubRefreshFailure('unknown');
      const store = refreshCapture.getStore();
      if (store) store.kind = failure.kind;
      loggerFor('github-user-token-refresh').warn(
        'GitHub token refresh failed',
        {
          code: GITHUB_REFRESH_FAILED,
          kind: failure.kind,
          ...(failure.status === undefined ? {} : { status: failure.status }),
        },
      );
      throw new Error(GITHUB_REFRESH_FAILED);
    }
  };
}

export async function captureGitHubRefresh<T>(
  run: () => Promise<T>,
): Promise<GitHubRefreshCapture<T>> {
  const store: RefreshCaptureStore = { kind: null };
  try {
    const value = await refreshCapture.run(store, run);
    return { ok: true, value };
  } catch {
    return { ok: false, kind: store.kind ?? 'unknown' };
  }
}
