import { isClientIdMetadataDocumentUrl } from '@canopy/mcp-oauth-core';
import { OAuthClientKind } from '../../../generated/client';
import { isIP } from 'node:net';
import { loggerFor } from '@/lib/logger';
import {
  CLIENT_RESOLUTION_LIMITS,
  isValidRegisteredRedirectUri,
  type ClientResolutionFailureCategory,
  type ResolvedOAuthClient,
} from './client-resolution-contract';
import type { OAuthDb, OAuthIssuerBinding } from './contract';
import { confidentialClientFor } from './confidential-clients';
import { isRecognizedCimdClient } from './recognized-cimd-origins';
import {
  fetchPublicHttpsResponse,
  PublicHttpsFetchError,
  type PublicHttpsFetchDependencies,
} from '../plugin-marketplaces/public-https-fetch';

const log = loggerFor('oauth-server');

export type ParsedClientMetadata = {
  clientId: string;
  displayName: string;
  domain: string;
  redirectUris: string[];
  metadata: Record<string, string | string[]>;
};

type ClientMetadataFetchResult =
  | { ok: true; json: unknown; headers: Headers; fetchedAt: Date }
  | { ok: false; category: ClientResolutionFailureCategory };

function isIpLiteral(hostname: string): boolean {
  return (
    isIP(hostname) !== 0 ||
    hostname.includes('[') ||
    hostname.includes(']') ||
    hostname.includes(':')
  );
}

export function isHostedClientMetadataDocumentUrl(
  value: string,
  issuer: OAuthIssuerBinding,
): boolean {
  if (value.length > 2048 || !isClientIdMetadataDocumentUrl(value)) {
    return false;
  }

  try {
    const documentUrl = new URL(value);
    const issuerUrl = new URL(issuer.issuerUrl);
    return (
      !isIpLiteral(documentUrl.hostname) &&
      documentUrl.origin !== issuerUrl.origin
    );
  } catch {
    return false;
  }
}

function isTimeoutError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'AbortError' ||
    error.name === 'TimeoutError' ||
    /abort|timeout|timed\s*out/i.test(error.message)
  );
}

function isDnsLookupError(error: Error): boolean {
  return /\b(?:dns|lookup|getaddrinfo|eai_[a-z]+|enotfound|enodata|eservfail)\b/i.test(
    `${error.name} ${error.message}`,
  );
}

function fetchFailureCategory(
  error: unknown,
  signal?: AbortSignal,
): ClientResolutionFailureCategory {
  if (isTimeoutError(error, signal)) return 'timeout';
  if (error instanceof PublicHttpsFetchError) {
    if (/public ip addresses/i.test(error.message)) return 'address';
    if (/size limit/i.test(error.message)) return 'size';
  }
  if (error instanceof Error && isDnsLookupError(error)) return 'dns';
  return 'connect';
}

export async function fetchClientMetadataDocument(
  url: string,
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    dependencies?: PublicHttpsFetchDependencies;
  },
): Promise<ClientMetadataFetchResult> {
  if (options.timeoutMs <= 0) return { ok: false, category: 'timeout' };

  const startedAt = Date.now();
  const failed = (
    category: ClientResolutionFailureCategory,
    status?: number,
  ): ClientMetadataFetchResult => {
    log.warn('[client-resolution] metadata fetch failed', {
      host: URL.canParse(url) ? new URL(url).host : null,
      category,
      status: status ?? null,
      durationMs: Date.now() - startedAt,
    });
    return { ok: false, category };
  };

  let response: Response;
  try {
    response = await fetchPublicHttpsResponse(
      url,
      { method: 'GET', headers: { accept: 'application/json' } },
      {
        maxBytes: CLIENT_RESOLUTION_LIMITS.fetchMaxBytes,
        timeoutMs: Math.min(
          options.timeoutMs,
          CLIENT_RESOLUTION_LIMITS.fetchTimeoutMs,
        ),
        signal: options.signal,
        dependencies: options.dependencies,
      },
    );
  } catch (error) {
    return failed(fetchFailureCategory(error, options.signal));
  }

  if (response.status !== 200) {
    // Bot protection and rate limits at client edges, plus upstream outages, are transient.
    if (
      response.status === 403 ||
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429 ||
      (response.status >= 500 && response.status < 600)
    ) {
      return failed('connect', response.status);
    }
    return failed('status', response.status);
  }
  const contentType = response.headers.get('content-type');
  if (
    contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
  ) {
    return failed('format', response.status);
  }

  let json: unknown;
  try {
    json = JSON.parse(await response.text());
  } catch {
    return failed('format', response.status);
  }

  return { ok: true, json, headers: response.headers, fetchedAt: new Date() };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => typeof item === 'string')
  );
}

function isValidRedirectUriArray(value: unknown): value is string[] {
  return (
    isStringArray(value) &&
    value.length >= 1 &&
    value.length <= 8 &&
    new Set(value).size === value.length &&
    value.every((redirectUri) => isValidRegisteredRedirectUri(redirectUri))
  );
}

function sanitizeDisplayName(value: string): string {
  const sanitized = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(sanitized).slice(0, 120).join('');
}

function isSafeClientUri(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !URL.canParse(value)
  ) {
    return false;
  }
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function addAllowedMetadata(
  document: Record<string, unknown>,
  metadata: Record<string, string | string[]>,
  redirectUris: string[],
): void {
  if (typeof document.client_name === 'string') {
    metadata.client_name = document.client_name;
  }
  if (isSafeClientUri(document.client_uri)) {
    metadata.client_uri = document.client_uri;
  }
  metadata.redirect_uris = redirectUris;
  if (isStringArray(document.grant_types)) {
    metadata.grant_types = document.grant_types;
  }
  if (isStringArray(document.response_types)) {
    metadata.response_types = document.response_types;
  }
  if (typeof document.token_endpoint_auth_method === 'string') {
    metadata.token_endpoint_auth_method = document.token_endpoint_auth_method;
  }
  for (const key of ['software_id', 'software_version']) {
    const value = document[key];
    if (typeof value === 'string' && value.length <= 255) {
      metadata[key] = value;
    }
  }
}

export function parseClientMetadataDocument(
  json: unknown,
  url: string,
):
  | { ok: true; document: ParsedClientMetadata }
  | { ok: false; category: 'validation' } {
  if (!isPlainObject(json)) return { ok: false, category: 'validation' };
  if (json.client_id !== url || typeof json.client_id !== 'string') {
    return { ok: false, category: 'validation' };
  }
  const redirectUris = json.redirect_uris;
  if (!isValidRedirectUriArray(redirectUris)) {
    return { ok: false, category: 'validation' };
  }
  const authMethod = json.token_endpoint_auth_method;
  const confidentialClient =
    authMethod === 'private_key_jwt' ? confidentialClientFor(url) : null;
  if (
    Object.hasOwn(json, 'token_endpoint_auth_method') &&
    authMethod !== 'none' &&
    authMethod !== 'private_key_jwt'
  ) {
    return { ok: false, category: 'validation' };
  }
  if (
    authMethod === 'private_key_jwt' &&
    (confidentialClient === null ||
      json.jwks_uri !== confidentialClient.jwksUri ||
      (Object.hasOwn(json, 'token_endpoint_auth_signing_alg') &&
        (typeof json.token_endpoint_auth_signing_alg !== 'string' ||
          !confidentialClient.algorithms.includes(
            json.token_endpoint_auth_signing_alg,
          ))))
  ) {
    return { ok: false, category: 'validation' };
  }
  if (
    Object.hasOwn(json, 'grant_types') &&
    (!isStringArray(json.grant_types) ||
      !json.grant_types.includes('authorization_code'))
  ) {
    return { ok: false, category: 'validation' };
  }
  if (
    Object.hasOwn(json, 'response_types') &&
    (!isStringArray(json.response_types) ||
      json.response_types.some((responseType) => responseType !== 'code'))
  ) {
    return { ok: false, category: 'validation' };
  }
  if (
    Object.hasOwn(json, 'client_secret') ||
    Object.hasOwn(json, 'jwks') ||
    // Only a reviewed confidential client, already checked above, may carry one.
    (Object.hasOwn(json, 'jwks_uri') && confidentialClient === null)
  ) {
    return { ok: false, category: 'validation' };
  }
  if (
    Object.hasOwn(json, 'client_name') &&
    typeof json.client_name !== 'string'
  ) {
    return { ok: false, category: 'validation' };
  }

  let domain: string;
  try {
    domain = new URL(url).hostname;
  } catch {
    return { ok: false, category: 'validation' };
  }

  const suppliedName =
    typeof json.client_name === 'string'
      ? sanitizeDisplayName(json.client_name)
      : '';
  const displayName =
    suppliedName.length > 0
      ? suppliedName
      : Array.from(domain).slice(0, 120).join('');
  const metadata: Record<string, string | string[]> = {};
  addAllowedMetadata(json, metadata, redirectUris);
  // Keep only the sanitized name, never the raw claimed string.
  if (suppliedName.length > 0) metadata.client_name = suppliedName;
  else delete metadata.client_name;
  if (confidentialClient !== null) {
    // The client picks any method both sides list (SEP-3149), so a reviewed
    // confidential client that also lists none may exchange without an assertion.
    const supported = json.token_endpoint_auth_methods_supported;
    metadata.token_endpoint_auth_methods_supported =
      isStringArray(supported) && supported.includes('none')
        ? ['none', 'private_key_jwt']
        : ['private_key_jwt'];
  }
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 32 * 1024) {
    return { ok: false, category: 'validation' };
  }

  return {
    ok: true,
    document: {
      clientId: url,
      displayName,
      domain,
      redirectUris,
      metadata,
    },
  };
}

function parseNonNegativeInteger(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed)) return Number.MAX_SAFE_INTEGER;
  return Math.min(parsed, Number.MAX_SAFE_INTEGER);
}

function clampFreshness(seconds: number): number {
  return Math.min(
    CLIENT_RESOLUTION_LIMITS.metadataMaxFreshnessSeconds,
    Math.max(0, Math.floor(seconds)),
  );
}

/**
 * Remaining freshness, per RFC 9111 §4.2: the freshness lifetime (`max-age`,
 * else `Expires` minus `Date`) minus the response's current age (the larger of
 * `Age` and the time since `Date`). No floor; clamped to 0..24 h; 1 h when the
 * response carries no usable cache header.
 */
export function metadataFreshnessSeconds(headers: Headers, now: Date): number {
  const cacheControl = headers.get('cache-control');
  const directives =
    cacheControl === null
      ? []
      : cacheControl.split(',').map((directive) => directive.trim());
  if (
    directives.some((directive) =>
      /^no-(?:store|cache)(?:\s*=|$)/i.test(directive),
    )
  ) {
    return 0;
  }

  const dateHeader = headers.get('date');
  const dateMs = dateHeader === null ? Number.NaN : Date.parse(dateHeader);
  const ageHeaderSeconds = parseNonNegativeInteger(headers.get('age')) ?? 0;
  const apparentAgeSeconds = Number.isFinite(dateMs)
    ? Math.max(0, (now.getTime() - dateMs) / 1000)
    : 0;
  const currentAgeSeconds = Math.max(ageHeaderSeconds, apparentAgeSeconds);

  for (const directive of directives) {
    // Recipients accept the quoted form senders must not generate (RFC 9111).
    const match = /^max-age\s*=\s*"?(\d+)"?$/i.exec(directive);
    const maxAge = parseNonNegativeInteger(match?.[1] ?? null);
    if (maxAge !== null) return clampFreshness(maxAge - currentAgeSeconds);
  }

  const expires = headers.get('expires');
  const expiresMs = expires === null ? Number.NaN : Date.parse(expires);
  if (Number.isFinite(expiresMs)) {
    // Without a Date header the lifetime is measured from now, so only Age applies.
    const lifetimeSeconds = Number.isFinite(dateMs)
      ? (expiresMs - dateMs) / 1000
      : (expiresMs - now.getTime()) / 1000;
    const ageSeconds = Number.isFinite(dateMs)
      ? currentAgeSeconds
      : ageHeaderSeconds;
    return clampFreshness(lifetimeSeconds - ageSeconds);
  }

  return CLIENT_RESOLUTION_LIMITS.metadataDefaultFreshnessSeconds;
}

export async function persistMetadataClient(
  tx: OAuthDb,
  input: {
    document: ParsedClientMetadata;
    fetchedAt: Date;
    freshnessSeconds: number;
  },
): Promise<ResolvedOAuthClient | null> {
  const { document, fetchedAt, freshnessSeconds } = input;
  const existing = await tx.oAuthClient.findUnique({
    where: { clientId: document.clientId },
    select: { kind: true },
  });
  // Only a CIMD row may be refreshed from a metadata document: a
  // PRE_REGISTERED or FIRST_PARTY (`canopy:slack`, CAN-7606) row is never
  // overwritten.
  if (existing && existing.kind !== OAuthClientKind.CIMD) return null;

  const metadataExpiresAt = new Date(
    fetchedAt.getTime() + freshnessSeconds * 1000,
  );
  const client = await tx.oAuthClient.upsert({
    where: { clientId: document.clientId },
    create: {
      clientId: document.clientId,
      kind: OAuthClientKind.CIMD,
      domain: document.domain,
      displayName: document.displayName,
      redirectUris: document.redirectUris,
      ownedHttpsRedirectUris: [],
      metadata: document.metadata,
      metadataFetchedAt: fetchedAt,
      metadataExpiresAt,
    },
    update: {
      kind: OAuthClientKind.CIMD,
      domain: document.domain,
      displayName: document.displayName,
      redirectUris: document.redirectUris,
      ownedHttpsRedirectUris: [],
      metadata: document.metadata,
      metadataFetchedAt: fetchedAt,
      metadataExpiresAt,
    },
  });
  if (!client.isEnabled) return null;

  return {
    oauthClientId: client.id,
    clientId: client.clientId,
    kind: 'cimd',
    displayName: client.displayName,
    domain: client.domain,
    redirectUris: client.redirectUris,
    ownedHttpsRedirectUris: [],
    recognizedClient: isRecognizedCimdClient(client.clientId),
    metadataDocumentHost: document.domain,
  };
}

export function isFreshClientRow(
  row: { isEnabled: boolean; kind: string; metadataExpiresAt: Date | null },
  now: Date,
): boolean {
  return (
    row.isEnabled &&
    row.kind === OAuthClientKind.CIMD &&
    row.metadataExpiresAt !== null &&
    row.metadataExpiresAt.getTime() > now.getTime()
  );
}
