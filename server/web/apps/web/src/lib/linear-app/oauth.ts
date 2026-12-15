// ---------------------------------------------------------------------------
// Linear OAuth calls for the "Unstoppable" app (CAN-10220): the authorize
// URL, the code exchange, token refresh and revoke, and who a token is.
// https://linear.app/developers/oauth-2-0-authentication
//
// PKCE (S256): the verifier is an HMAC of the attempt's state under the
// client secret, so it needs no stored column and stays bound to that one
// attempt: a code minted for another attempt fails the exchange.
// Cleanup failures log reason codes only; no error or result carries a token.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { loggerFor } from '@/lib/logger';
import { AAD_FIELD_SEPARATOR } from '@/lib/crypto/envelope-encryption';
import { isLinearId, type LinearAppConfig } from './config';

export type LinearFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

const log = loggerFor('linear-app/oauth');

const AUTHORIZE_URL = 'https://linear.app/oauth/authorize';
const TOKEN_URL = 'https://api.linear.app/oauth/token';
const REVOKE_URL = 'https://api.linear.app/oauth/revoke';
export const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
/** Inside the install store's refresh transaction timeout. */
const REQUEST_TIMEOUT_MS = 10_000;

export function linearPkce(
  state: string,
  clientSecret: string,
): { readonly verifier: string; readonly challenge: string } {
  const verifier = createHmac('sha256', clientSecret)
    .update(['linear-pkce', state].join(AAD_FIELD_SEPARATOR), 'utf8')
    .digest('base64url');
  const challenge = createHash('sha256')
    .update(verifier, 'ascii')
    .digest('base64url');
  return { verifier, challenge };
}

export function linearAuthorizeUrl(input: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly actor: 'user' | 'app';
  readonly scopes: readonly string[];
  readonly codeChallenge: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', input.scopes.join(','));
  url.searchParams.set('state', input.state);
  url.searchParams.set('actor', input.actor);
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface LinearTokenGrant {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
  /** As granted; `null` when Linear's answer names none. */
  readonly scopes: readonly string[] | null;
}

function scopesOf(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return null;
  const parts =
    typeof value === 'string'
      ? value.split(/[\s,]+/)
      : Array.isArray(value)
        ? value
        : undefined;
  if (parts === undefined) return undefined;
  const scopes = parts.filter(
    (part): part is string => typeof part === 'string' && part !== '',
  );
  return scopes.length === parts.filter((part) => part !== '').length
    ? scopes
    : undefined;
}

function grantOf(body: unknown): LinearTokenGrant | null {
  if (typeof body !== 'object' || body === null) return null;
  const accessToken: unknown = Reflect.get(body, 'access_token');
  const refreshToken: unknown = Reflect.get(body, 'refresh_token');
  const expiresIn: unknown = Reflect.get(body, 'expires_in');
  const scopes = scopesOf(Reflect.get(body, 'scope'));
  if (
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    typeof refreshToken !== 'string' ||
    refreshToken === '' ||
    typeof expiresIn !== 'number' ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn <= 0 ||
    scopes === undefined
  )
    return null;
  return { accessToken, refreshToken, expiresInSeconds: expiresIn, scopes };
}

type TokenResponse =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'refused'; readonly error: string | null }
  | { readonly kind: 'failed' };

async function postToken(
  fetchImpl: LinearFetch,
  params: Record<string, string>,
): Promise<TokenResponse> {
  try {
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return { kind: 'ok', body };
    if (response.status === 400 || response.status === 401) {
      const error: unknown =
        typeof body === 'object' && body !== null
          ? Reflect.get(body, 'error')
          : null;
      return {
        kind: 'refused',
        error: typeof error === 'string' ? error : null,
      };
    }
    return { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

/** Exchanges an authorization code; `null` on any failure. */
export async function exchangeLinearCode(
  fetchImpl: LinearFetch,
  config: LinearAppConfig,
  input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly codeVerifier: string;
  },
): Promise<LinearTokenGrant | null> {
  const response = await postToken(fetchImpl, {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code_verifier: input.codeVerifier,
  });
  return response.kind === 'ok' ? grantOf(response.body) : null;
}

export type LinearTokenRefreshResult =
  | { readonly kind: 'rotated'; readonly grant: LinearTokenGrant }
  /** Linear refused the refresh token for good: the app must be reinstalled. */
  | { readonly kind: 'dead' }
  /** Anything else; the stored pair is kept. */
  | { readonly kind: 'failed' };

/**
 * Exchanges a refresh token for the next pair. Linear rotates refresh tokens
 * and accepts the old one again for 30 minutes, so a lost answer is retried
 * with the stored token.
 */
export async function refreshLinearToken(
  fetchImpl: LinearFetch,
  config: LinearAppConfig,
  refreshToken: string,
): Promise<LinearTokenRefreshResult> {
  const response = await postToken(fetchImpl, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  if (response.kind === 'refused')
    return response.error === 'invalid_grant'
      ? { kind: 'dead' }
      : { kind: 'failed' };
  if (response.kind === 'failed') return { kind: 'failed' };
  const grant = grantOf(response.body);
  return grant === null ? { kind: 'failed' } : { kind: 'rotated', grant };
}

/** Revokes an access token; logs cleanup failures without credentials. */
export async function revokeLinearToken(
  fetchImpl: LinearFetch,
  token: string,
): Promise<void> {
  try {
    const response = await fetchImpl(REVOKE_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Bearer ${token}`,
      },
      body: new URLSearchParams({
        token,
        token_type_hint: 'access_token',
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok)
      log.warn('linear.install.revoke_failed', { reason: 'http_error' });
  } catch {
    log.warn('linear.install.revoke_failed', { reason: 'request_failed' });
  }
}

export interface LinearViewer {
  readonly id: string;
  readonly organizationId: string;
  /** A hint for which button to show; Linear's consent screen decides. */
  readonly admin: boolean;
  readonly app: boolean;
}

/**
 * Who `token` is: for an app token the app's user in that workspace. `null`
 * on any failure or an answer that is not the expected shape.
 */
export async function readLinearViewer(
  fetchImpl: LinearFetch,
  token: string,
): Promise<LinearViewer | null> {
  try {
    const response = await fetchImpl(LINEAR_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        query: 'query { viewer { id admin app organization { id } } }',
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const data: unknown =
      typeof body === 'object' && body !== null
        ? Reflect.get(body, 'data')
        : null;
    const viewer: unknown =
      typeof data === 'object' && data !== null
        ? Reflect.get(data, 'viewer')
        : null;
    if (typeof viewer !== 'object' || viewer === null) return null;
    const id: unknown = Reflect.get(viewer, 'id');
    const admin: unknown = Reflect.get(viewer, 'admin');
    const app: unknown = Reflect.get(viewer, 'app');
    const organization: unknown = Reflect.get(viewer, 'organization');
    const organizationId: unknown =
      typeof organization === 'object' && organization !== null
        ? Reflect.get(organization, 'id')
        : null;
    if (!isLinearId(id) || !isLinearId(organizationId)) return null;
    return { id, organizationId, admin: admin === true, app: app === true };
  } catch {
    return null;
  }
}
