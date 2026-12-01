export interface ResolvedOidcMetadata {
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  jwksUrl: string;
}

export interface LoadOidcMetadataOptions {
  issuer?: string;
  discoveryUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  promise: Promise<ResolvedOidcMetadata>;
  expiresAt: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const metadataCache = new Map<string, CacheEntry>();
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function requiredText(value: string | undefined, name: string): string {
  const resolved = value?.trim();
  if (!resolved) throw new Error(`OIDC ${name} is required`);
  return resolved;
}

function absoluteHttpUrl(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`OIDC metadata ${name} is required`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`OIDC metadata ${name} must be an absolute URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`OIDC metadata ${name} must use HTTP or HTTPS`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`OIDC metadata ${name} must not contain credentials`);
  }
  if (parsed.hash) {
    throw new Error(`OIDC metadata ${name} must not contain a fragment`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (parsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `OIDC metadata ${name} must use HTTPS outside loopback development`,
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown, name: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string')
  ) {
    throw new Error(`OIDC metadata ${name} must be a string array`);
  }
  return value;
}

function requireSupport(
  values: string[],
  expected: string,
  name: string,
): void {
  if (!values.includes(expected)) {
    throw new Error(`OIDC metadata does not support required ${name}`);
  }
}

function validateMetadata(
  value: unknown,
  configuredIssuer: string,
): ResolvedOidcMetadata {
  if (!isRecord(value)) {
    throw new Error('OIDC discovery response must be an object');
  }
  const metadata = value;
  if (metadata.issuer !== configuredIssuer) {
    throw new Error(
      'OIDC discovery issuer does not exactly match configuration',
    );
  }

  const grants = stringArray(
    metadata.grant_types_supported,
    'grant_types_supported',
  );
  const responses = stringArray(
    metadata.response_types_supported,
    'response_types_supported',
  );
  const challenges = stringArray(
    metadata.code_challenge_methods_supported,
    'code_challenge_methods_supported',
  );
  const scopes = stringArray(metadata.scopes_supported, 'scopes_supported');
  const authentication = stringArray(
    metadata.token_endpoint_auth_methods_supported,
    'token_endpoint_auth_methods_supported',
  );
  const signingAlgorithms = stringArray(
    metadata.id_token_signing_alg_values_supported,
    'id_token_signing_alg_values_supported',
  );

  requireSupport(grants, 'authorization_code', 'authorization_code grant');
  requireSupport(responses, 'code', 'code response type');
  requireSupport(challenges, 'S256', 'PKCE S256');
  for (const scope of ['openid', 'profile', 'email']) {
    requireSupport(scopes, scope, `${scope} scope`);
  }
  requireSupport(
    authentication,
    'client_secret_basic',
    'client_secret_basic authentication',
  );
  requireSupport(signingAlgorithms, 'EdDSA', 'EdDSA ID-token signing');

  return {
    issuer: configuredIssuer,
    authorizationUrl: absoluteHttpUrl(
      metadata.authorization_endpoint,
      'authorization_endpoint',
    ),
    tokenUrl: absoluteHttpUrl(metadata.token_endpoint, 'token_endpoint'),
    userInfoUrl: absoluteHttpUrl(
      metadata.userinfo_endpoint,
      'userinfo_endpoint',
    ),
    jwksUrl: absoluteHttpUrl(metadata.jwks_uri, 'jwks_uri'),
  };
}

async function fetchAndValidate(
  issuer: string,
  discoveryUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ResolvedOidcMetadata> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(discoveryUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(
        `OIDC discovery request failed with status ${response.status}`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error('OIDC discovery response was not valid JSON');
    }
    return validateMetadata(body, issuer);
  } finally {
    clearTimeout(timeout);
  }
}

/** Strictly validate and briefly cache the configured OIDC discovery document. */
export function loadOidcMetadata(
  options: LoadOidcMetadataOptions = {},
): Promise<ResolvedOidcMetadata> {
  const issuer = requiredText(
    options.issuer ?? process.env.CANOPY_WEB_OIDC_ISSUER,
    'issuer',
  );
  const discoveryUrl = requiredText(
    options.discoveryUrl ?? process.env.CANOPY_WEB_OIDC_DISCOVERY_URL,
    'discovery URL',
  );
  absoluteHttpUrl(issuer, 'issuer');
  absoluteHttpUrl(discoveryUrl, 'discovery URL');

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('OIDC discovery timeout must be positive');
  }
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) {
    throw new Error('OIDC discovery cache TTL must not be negative');
  }

  const key = `${issuer}\u0000${discoveryUrl}`;
  const existing = metadataCache.get(key);
  const currentTime = now();
  if (existing && existing.expiresAt > currentTime) return existing.promise;

  const promise = fetchAndValidate(issuer, discoveryUrl, fetchImpl, timeoutMs);
  const entry = { promise, expiresAt: currentTime + cacheTtlMs };
  metadataCache.set(key, entry);
  void promise.catch(() => {
    if (metadataCache.get(key) === entry) metadataCache.delete(key);
  });
  return promise;
}
