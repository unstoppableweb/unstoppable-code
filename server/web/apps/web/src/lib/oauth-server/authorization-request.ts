import { digestKey } from './client-resolution-contract';
import type { ResolvedOAuthClient } from './client-resolution-contract';
import type { AuthorizationRequestOutcome } from './authorization-contract';
import { matchRedirectUri, authorizationTrust } from './redirect-uris';
import { resolveOAuthClient } from './resolve-client';
import {
  isGrantableScope,
  normalizeLegacyTasksScopes,
  parseScopeParameter,
} from './scopes';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { serverForIdentityResource, type OAuthServerIdentity } from './issuer';

const STATE_MAX_LENGTH = 1024;
const CLIENT_ID_MAX_LENGTH = 2048;

export function authorizationRequestContext(
  headers: Headers,
  now: Date = new Date(),
): { sourceDigest: string; deadline: Date } {
  const ip = resolveTrustedClientIp({ headers });
  return {
    sourceDigest: digestKey('source', ip ?? 'unknown'),
    deadline: new Date(now.getTime() + 10_000),
  };
}

function pageError(
  reason: 'invalid_client' | 'invalid_redirect_uri' | 'invalid_request',
): AuthorizationRequestOutcome {
  return { ok: false, delivery: 'page', reason };
}

function redirectError(
  identity: OAuthServerIdentity,
  redirectUri: string,
  error: string,
  state: string | null,
): AuthorizationRequestOutcome {
  const location = new URL(redirectUri);
  location.searchParams.append('error', error);
  if (state !== null) location.searchParams.append('state', state);
  location.searchParams.append('iss', identity.issuer.issuerUrl);
  return { ok: false, delivery: 'redirect', location: location.toString() };
}

function validState(params: URLSearchParams): string | null {
  const values = params.getAll('state');
  if (values.length !== 1) return null;
  const state = values[0];
  return state.length >= 1 && state.length <= STATE_MAX_LENGTH ? state : null;
}

function hasRepeatedParameter(params: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const [name] of params) {
    if (seen.has(name)) return true;
    seen.add(name);
  }
  return false;
}

export async function validateAuthorizationRequest(
  params: URLSearchParams,
  identity: OAuthServerIdentity,
  context: { sourceDigest: string; deadline: Date; signal?: AbortSignal },
): Promise<AuthorizationRequestOutcome> {
  if (
    params.getAll('client_id').length > 1 ||
    params.getAll('redirect_uri').length > 1
  ) {
    return pageError('invalid_request');
  }

  const clientId = params.get('client_id');
  if (
    clientId === null ||
    clientId.length === 0 ||
    clientId.length > CLIENT_ID_MAX_LENGTH
  ) {
    return pageError('invalid_client');
  }

  const resolved = await resolveOAuthClient({
    clientId,
    context: {
      issuer: identity.issuer,
      sourceDigest: context.sourceDigest,
      deadline: context.deadline,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    },
  });
  if (!resolved.ok) {
    if (resolved.failure.error === 'temporarily_unavailable') {
      return {
        ok: false,
        delivery: 'unavailable',
        retryAfterSeconds: resolved.failure.retryAfterSeconds,
      };
    }
    return pageError('invalid_client');
  }

  const client: ResolvedOAuthClient = resolved.client;
  const requestedRedirectUri = params.get('redirect_uri');
  if (requestedRedirectUri === null) return pageError('invalid_redirect_uri');
  const redirectUri = matchRedirectUri(client, requestedRedirectUri);
  if (redirectUri === null) return pageError('invalid_redirect_uri');

  const state = validState(params);
  if (hasRepeatedParameter(params)) {
    return redirectError(identity, redirectUri, 'invalid_request', state);
  }

  const responseType = params.get('response_type');
  if (responseType === null) {
    return redirectError(identity, redirectUri, 'invalid_request', state);
  }
  if (responseType !== 'code') {
    return redirectError(
      identity,
      redirectUri,
      'unsupported_response_type',
      state,
    );
  }

  const stateValues = params.getAll('state');
  if (stateValues.length === 1 && state === null) {
    return redirectError(identity, redirectUri, 'invalid_request', null);
  }

  const challengeMethod = params.get('code_challenge_method');
  const codeChallenge = params.get('code_challenge');
  if (
    challengeMethod !== 'S256' ||
    codeChallenge === null ||
    !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
  ) {
    return redirectError(identity, redirectUri, 'invalid_request', state);
  }

  const resource = params.get('resource');
  if (resource === null) {
    return redirectError(identity, redirectUri, 'invalid_request', state);
  }
  const server = serverForIdentityResource(identity, resource);
  if (server === null) {
    return redirectError(identity, redirectUri, 'invalid_target', state);
  }

  const scopeParameter = params.get('scope');
  const parsedRequestedScopes =
    scopeParameter === null ? [] : parseScopeParameter(scopeParameter);
  const requestedScopes =
    parsedRequestedScopes === null
      ? null
      : normalizeLegacyTasksScopes(parsedRequestedScopes, server);
  if (
    requestedScopes === null ||
    requestedScopes.some((scope) => !isGrantableScope(scope, server))
  ) {
    return redirectError(identity, redirectUri, 'invalid_scope', state);
  }

  return {
    ok: true,
    request: {
      identity,
      server,
      resource,
      client,
      redirectUri,
      trust: authorizationTrust(client, redirectUri),
      codeChallenge,
      state,
      requestedScopes,
    },
  };
}
