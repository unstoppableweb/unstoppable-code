import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import {
  buildAuthorizationServerMetadataUrls,
  buildCanonicalResourceUrl,
  buildProtectedResourceMetadataUrls,
  isClientIdMetadataDocumentUrl,
  isTrustedOAuthEndpointPair,
  isTrustedOAuthEndpointPairForResource,
  loopbackOriginOf,
  parseAuthorizationServerMetadata,
  parseDiscoveredOAuthUrl,
  parseDiscoveredPublicHttpsUrl,
  parseHttpUrl,
  parseProtectedResourceMetadata,
  selectTokenEndpointAuthMethod,
  supportsClientIdMetadataDocument,
  supportsPkceS256,
  type AuthorizationServerMetadata,
  type ProtectedResourceMetadata,
  type TokenEndpointAuthMethod,
} from '@canopy/mcp-oauth-core';
import {
  MCP_DESKTOP_OAUTH_REDIRECT_URIS,
  mcpDesktopClientMetadataDocumentPath,
  type McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { isNonPublicIpAddress } from '../non-public-address';
import type { AuthorizationChallenge, McpHttpOAuthProbe } from './oauth-probe';
import type {
  fetchPinnedHttpGetResponse,
  fetchPinnedHttpResponse,
  PinnedHttpAddress,
} from './pinned-http-fetch';
import type { McpOAuthSignInConfig } from './sign-in-flow';
import { resolveMcpGoogleOAuthClientSecret } from './google-client-secret';

const OAUTH_HTTP_TIMEOUT_MS = 30_000;
const MAX_METADATA_REDIRECTS = 5;

export interface McpOAuthDiscoveryOptions {
  readonly probe: Pick<
    McpHttpOAuthProbe,
    'probeMcpHttpOAuthRequirementUncached'
  >;
  readonly fetchPinnedGet: typeof fetchPinnedHttpGetResponse;
  readonly fetchPinnedPost: typeof fetchPinnedHttpResponse;
  readonly fetch?: typeof fetch;
  readonly clientName: string;
  readonly clientIdMetadataDocumentUrl: (redirectUri: string) => string | null;
  readonly bundledGoogleClientSecret: () => string | undefined;
}

export interface McpOAuthDiscovery {
  resolveConfig(
    definition: McpServerDefinitionData,
    redirectUri: string,
    discoveryHeaders?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<McpOAuthSignInConfig>;
}

export async function resolveMcpOAuthPublicAddresses(
  url: URL,
  label: string,
): Promise<PinnedHttpAddress[]> {
  const normalizedHostname = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  const family = isIP(normalizedHostname);
  const resolved =
    family === 0
      ? await lookup(normalizedHostname, { all: true, verbatim: true })
      : [{ address: normalizedHostname, family }];
  if (
    resolved.length === 0 ||
    resolved.some(
      ({ address }) => isIP(address) === 0 || isNonPublicIpAddress(address),
    )
  ) {
    throw new Error(`${label} must resolve only to public network addresses.`);
  }
  return resolved.map(({ address, family: addressFamily }) => ({
    address,
    family: addressFamily === 6 ? 6 : 4,
  }));
}

export function mcpDesktopClientIdMetadataDocumentUrl(
  redirectUri: string,
  brandId: string,
  cloudBaseUrl: string | null,
): string | null {
  if (!MCP_DESKTOP_OAUTH_REDIRECT_URIS.includes(redirectUri)) return null;
  if (cloudBaseUrl === null) return null;
  let url: string;
  try {
    url = new URL(
      `/api${mcpDesktopClientMetadataDocumentPath(brandId)}`,
      cloudBaseUrl,
    ).toString();
  } catch {
    return null;
  }
  return isClientIdMetadataDocumentUrl(url) ? url : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const entry = value[key];
  return typeof entry === 'string' && entry.trim().length > 0
    ? entry.trim()
    : undefined;
}

function firstNonEmptyString(
  ...values: Array<string | undefined>
): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0);
}

function normalizeResourceIdentifier(
  payload: Record<string, unknown>,
  mcpUrl: string,
  mcpOrigin: string,
): { normalized: Record<string, unknown>; expectedResource: string } {
  const canonical = buildCanonicalResourceUrl(mcpUrl);
  const resource = payload.resource;
  if (resource === undefined) {
    return {
      normalized: { ...payload, resource: canonical },
      expectedResource: canonical,
    };
  }
  if (typeof resource !== 'string') {
    return { normalized: payload, expectedResource: canonical };
  }
  try {
    const sameOrigin =
      parseHttpUrl(resource, 'Protected resource URL').origin === mcpOrigin;
    return {
      normalized: payload,
      expectedResource: sameOrigin ? resource : canonical,
    };
  } catch {
    return { normalized: payload, expectedResource: canonical };
  }
}

function tokenEndpointAuthMethodFor(
  clientSecret: string | undefined,
  metadata: AuthorizationServerMetadata | null,
): TokenEndpointAuthMethod {
  if (!clientSecret) return 'none';
  return (
    (metadata && selectTokenEndpointAuthMethod(metadata, true)) ??
    'client_secret_post'
  );
}

export function createMcpOAuthDiscovery(
  options: McpOAuthDiscoveryOptions,
): McpOAuthDiscovery {
  const fetchPlain: typeof fetch = (input, init) =>
    (options.fetch ?? globalThis.fetch)(input, init);
  const timeout = (signal: AbortSignal | undefined): AbortSignal =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS)])
      : AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS);

  async function fetchJsonObject(
    url: URL,
    requirePublicAddress: boolean,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown> | null> {
    try {
      let nextUrl = url;
      for (
        let redirects = 0;
        redirects <= MAX_METADATA_REDIRECTS;
        redirects += 1
      ) {
        const response = requirePublicAddress
          ? await options.fetchPinnedGet(
              nextUrl,
              await resolveMcpOAuthPublicAddresses(
                nextUrl,
                'OAuth metadata URL',
              ),
              { Accept: 'application/json' },
              timeout(signal),
            )
          : await fetchPlain(nextUrl, {
              headers: { Accept: 'application/json' },
              ...(signal ? { signal } : {}),
            });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => undefined);
          if (
            !requirePublicAddress ||
            !location ||
            redirects === MAX_METADATA_REDIRECTS
          ) {
            return null;
          }
          nextUrl = parseDiscoveredPublicHttpsUrl(
            new URL(location, nextUrl).toString(),
            'OAuth metadata redirect URL',
          );
          continue;
        }
        if (!response.ok) {
          return null;
        }
        const payload: unknown = await response.json();
        return isRecord(payload) ? payload : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function discoverProtectedResourceMetadata(
    mcpUrl: string,
    challenge: AuthorizationChallenge,
    signal: AbortSignal | undefined,
  ): Promise<ProtectedResourceMetadata | null> {
    const mcpOrigin = parseHttpUrl(mcpUrl, 'MCP server URL').origin;
    let urls = buildProtectedResourceMetadataUrls(mcpUrl);
    if (challenge.resourceMetadataUrl) {
      try {
        const metadataUrl = parseHttpUrl(
          challenge.resourceMetadataUrl,
          'Resource metadata URL',
        );
        if (metadataUrl.origin === mcpOrigin) {
          urls = [metadataUrl];
        }
      } catch {}
    }

    for (const url of urls) {
      const payload = await fetchJsonObject(url, false, signal);
      if (!payload) {
        continue;
      }
      const { normalized, expectedResource } = normalizeResourceIdentifier(
        payload,
        mcpUrl,
        mcpOrigin,
      );
      const metadata = parseProtectedResourceMetadata(
        normalized,
        expectedResource,
        loopbackOriginOf(mcpUrl),
      );
      if (metadata) {
        return metadata;
      }
    }
    return null;
  }

  async function discoverAuthorizationServerMetadata(
    issuer: string,
    loopbackOrigin: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<AuthorizationServerMetadata | null> {
    parseDiscoveredOAuthUrl(issuer, 'Authorization server URL', loopbackOrigin);
    for (const url of buildAuthorizationServerMetadataUrls(
      issuer,
      loopbackOrigin,
    )) {
      const payload = await fetchJsonObject(
        url,
        url.origin !== loopbackOrigin,
        signal,
      );
      if (!payload) {
        continue;
      }
      const metadata = parseAuthorizationServerMetadata(
        payload,
        issuer,
        loopbackOrigin,
      );
      if (metadata) {
        return metadata;
      }
    }
    return null;
  }

  async function registerDynamicClient(
    registrationEndpoint: string,
    redirectUri: string,
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    try {
      const url = parseDiscoveredPublicHttpsUrl(
        registrationEndpoint,
        'OAuth registration endpoint',
      );
      const response = await options.fetchPinnedPost(
        url,
        await resolveMcpOAuthPublicAddresses(
          url,
          'OAuth registration endpoint',
        ),
        {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        JSON.stringify({
          client_name: options.clientName,
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
        timeout(signal),
      );
      if (!response.ok) {
        return null;
      }
      const payload: unknown = await response.json();
      return isRecord(payload)
        ? (readString(payload, 'client_id') ?? null)
        : null;
    } catch {
      return null;
    }
  }

  async function resolveConfig(
    definition: McpServerDefinitionData,
    redirectUri: string,
    discoveryHeaders: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<McpOAuthSignInConfig> {
    const oauth = definition.oauth ?? {};
    if (!definition.url) {
      throw new Error('MCP server URL is required for OAuth discovery.');
    }

    const { challenge } =
      await options.probe.probeMcpHttpOAuthRequirementUncached(
        definition.url,
        discoveryHeaders,
      );
    const resourceMetadata = await discoverProtectedResourceMetadata(
      definition.url,
      challenge,
      signal,
    );
    const authorizationServer =
      resourceMetadata?.authorizationServers[0] ?? undefined;
    const loopbackOrigin = loopbackOriginOf(definition.url);
    const authorizationServerMetadata = authorizationServer
      ? await discoverAuthorizationServerMetadata(
          authorizationServer,
          loopbackOrigin,
          signal,
        )
      : null;

    const manualAuthorizationUrl = firstNonEmptyString(oauth.authorizationUrl);
    const manualTokenUrl = firstNonEmptyString(oauth.tokenUrl);
    const authorizationUrl = firstNonEmptyString(
      manualAuthorizationUrl,
      authorizationServerMetadata?.authorizationEndpoint,
    );
    const tokenUrl = firstNonEmptyString(
      manualTokenUrl,
      authorizationServerMetadata?.tokenEndpoint,
    );
    if (!authorizationUrl || !tokenUrl) {
      throw new Error(
        'Could not discover OAuth authorization and token endpoints. Add manual OAuth overrides in Advanced settings.',
      );
    }
    if (
      authorizationServerMetadata &&
      !manualAuthorizationUrl &&
      !supportsPkceS256(authorizationServerMetadata)
    ) {
      throw new Error(
        'This server’s sign-in doesn’t support the PKCE protection MCP requires, so it can’t connect.',
      );
    }
    const authorizationOrigin = parseHttpUrl(
      authorizationUrl,
      'OAuth authorization URL',
    ).origin;
    const tokenOrigin = parseHttpUrl(tokenUrl, 'OAuth token URL').origin;
    if (authorizationOrigin !== tokenOrigin) {
      if (manualAuthorizationUrl || manualTokenUrl) {
        throw new Error(
          'OAuth authorization and token endpoints must use the same origin.',
        );
      }
      const delegatedAuthorizationUrl = parseDiscoveredPublicHttpsUrl(
        authorizationUrl,
        'OAuth authorization endpoint',
      );
      const delegatedTokenUrl = parseDiscoveredPublicHttpsUrl(
        tokenUrl,
        'OAuth token endpoint',
      );
      if (
        !isTrustedOAuthEndpointPair(
          delegatedAuthorizationUrl,
          delegatedTokenUrl,
        )
      ) {
        throw new Error(
          'OAuth authorization and token endpoints must use a trusted origin pair.',
        );
      }
      const protectedResourceUrl = parseHttpUrl(
        resourceMetadata?.resource ?? definition.url,
        'Protected resource URL',
      );
      if (
        !isTrustedOAuthEndpointPairForResource(
          protectedResourceUrl,
          delegatedAuthorizationUrl,
          delegatedTokenUrl,
        )
      ) {
        throw new Error(
          'OAuth delegated endpoints are not trusted for this protected resource.',
        );
      }
      await Promise.all([
        resolveMcpOAuthPublicAddresses(
          delegatedAuthorizationUrl,
          'OAuth authorization endpoint',
        ),
        resolveMcpOAuthPublicAddresses(
          delegatedTokenUrl,
          'OAuth token endpoint',
        ),
      ]);
    }

    const issuerBinding =
      authorizationServerMetadata && !manualAuthorizationUrl && !manualTokenUrl
        ? {
            issuer: authorizationServerMetadata.issuer,
            required:
              authorizationServerMetadata.authorizationResponseIssParameterSupported,
          }
        : undefined;
    const manualClientId = firstNonEmptyString(oauth.clientId);
    const metadataDocumentClientId =
      !manualClientId &&
      issuerBinding?.required &&
      authorizationServerMetadata &&
      supportsClientIdMetadataDocument(authorizationServerMetadata)
        ? options.clientIdMetadataDocumentUrl(redirectUri)
        : null;
    const dynamicClientId =
      manualClientId ||
      metadataDocumentClientId ||
      !authorizationServerMetadata?.registrationEndpoint
        ? null
        : await registerDynamicClient(
            authorizationServerMetadata.registrationEndpoint,
            redirectUri,
            signal,
          );
    const clientId = firstNonEmptyString(
      manualClientId,
      metadataDocumentClientId ?? dynamicClientId ?? undefined,
    );
    if (!clientId) {
      throw new Error(
        'Could not discover an OAuth client ID. Add a Client ID in Advanced OAuth settings.',
      );
    }

    const clientSecret = metadataDocumentClientId
      ? undefined
      : resolveMcpGoogleOAuthClientSecret(
          oauth.clientSecret,
          definition.url,
          tokenUrl,
          options.bundledGoogleClientSecret,
        );
    return {
      clientId,
      clientSecret,
      tokenEndpointAuthMethod: tokenEndpointAuthMethodFor(
        clientSecret,
        manualTokenUrl ? null : authorizationServerMetadata,
      ),
      authorizationUrl,
      authorizationUrlRequiresPublicAddress:
        manualAuthorizationUrl === undefined &&
        authorizationOrigin !== loopbackOrigin,
      tokenUrl,
      tokenUrlRequiresPublicAddress:
        manualTokenUrl === undefined && tokenOrigin !== loopbackOrigin,
      scopes:
        oauth.scopes && oauth.scopes.length > 0
          ? oauth.scopes
          : challenge.scopes && challenge.scopes.length > 0
            ? challenge.scopes
            : resourceMetadata?.scopesSupported &&
                resourceMetadata.scopesSupported.length > 0
              ? resourceMetadata.scopesSupported
              : (authorizationServerMetadata?.scopesSupported ?? []),
      ...(oauth.audience !== undefined ? { audience: oauth.audience } : {}),
      resource:
        resourceMetadata?.resource ?? buildCanonicalResourceUrl(definition.url),
      ...(issuerBinding ? { issuerBinding } : {}),
    };
  }

  return { resolveConfig };
}
