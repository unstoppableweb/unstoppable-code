import {
  buildCanonicalResourceUrl,
  isAccessTokenFresh,
  parseDiscoveredPublicHttpsUrl,
  parseHttpUrl,
  parseTokenResponse,
  tokenEndpointClientAuthentication,
  type TokenExchangeResult,
  type TokenRequestConfig,
} from '@canopy/mcp-oauth-core';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import { untilAborted } from './abort';
import { resolveMcpGoogleOAuthClientSecret } from './google-client-secret';
import {
  McpOAuthRefreshUnavailable,
  McpOAuthTokenEndpointError,
} from './errors';
import type {
  McpOAuthStoredToken,
  McpOAuthTokenAuthority,
} from './token-authority';
import { MCP_OAUTH_MISSING_REVISION } from './token-document';

export { resolveMcpGoogleOAuthClientSecret } from './google-client-secret';

export const MCP_OAUTH_HTTP_TIMEOUT_MS = 30_000;
export const MCP_OAUTH_REFRESH_RETRY_MS = 30_000;

export interface McpOAuthPinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface McpOAuthTokenTransport {
  post(
    url: URL,
    init: {
      method: 'POST';
      headers: Record<string, string>;
      body: URLSearchParams;
      signal?: AbortSignal;
    },
  ): Promise<Response>;
  postPinned(
    url: URL,
    addresses: readonly McpOAuthPinnedAddress[],
    headers: Record<string, string>,
    body: string,
    signal: AbortSignal,
  ): Promise<Response>;
  resolvePublicAddresses(
    url: URL,
    label: string,
  ): Promise<readonly McpOAuthPinnedAddress[]>;
}

export type McpOAuthTokenFailureSource =
  | 'mcp.oauth.exchange'
  | 'mcp.oauth.refresh';

async function postToPublicTokenUrl(
  transport: McpOAuthTokenTransport,
  tokenUrl: URL,
  headers: Record<string, string>,
  body: URLSearchParams,
  signal: AbortSignal | undefined,
  abortAddressLookup: boolean,
): Promise<Response> {
  const pinnedUrl = parseDiscoveredPublicHttpsUrl(
    tokenUrl.toString(),
    'OAuth token endpoint',
  );
  const lookup = transport.resolvePublicAddresses(
    tokenUrl,
    'OAuth token endpoint',
  );
  if (!abortAddressLookup)
    return transport.postPinned(
      pinnedUrl,
      await lookup,
      headers,
      body.toString(),
      signal ?? AbortSignal.timeout(MCP_OAUTH_HTTP_TIMEOUT_MS),
    );
  const bound = signal ?? AbortSignal.timeout(MCP_OAUTH_HTTP_TIMEOUT_MS);
  const addresses = await untilAborted(lookup, bound);
  bound.throwIfAborted();
  return transport.postPinned(
    pinnedUrl,
    addresses,
    headers,
    body.toString(),
    bound,
  );
}

export async function requestMcpOAuthToken(
  transport: McpOAuthTokenTransport,
  oauth: TokenRequestConfig,
  body: URLSearchParams,
  signal?: AbortSignal,
  options: { readonly abortAddressLookup?: boolean } = {},
): Promise<TokenExchangeResult> {
  const tokenUrl = parseHttpUrl(oauth.tokenUrl, 'OAuth token URL');
  const client = tokenEndpointClientAuthentication(oauth);
  for (const [name, value] of Object.entries(client.body))
    body.set(name, value);

  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    ...client.headers,
  };
  const response = oauth.tokenUrlRequiresPublicAddress
    ? await postToPublicTokenUrl(
        transport,
        tokenUrl,
        headers,
        body,
        signal,
        options.abortAddressLookup === true,
      )
    : await transport.post(tokenUrl, {
        method: 'POST',
        headers,
        body,
        signal,
      });

  if (!response.ok) {
    let code: string | undefined;
    try {
      const payload: unknown = await response.json();
      if (
        typeof payload === 'object' &&
        payload !== null &&
        'error' in payload &&
        typeof payload.error === 'string'
      )
        code = payload.error;
    } catch {}
    throw new McpOAuthTokenEndpointError(response.status, code);
  }

  const payload: unknown = await response.json();
  return parseTokenResponse(payload);
}

function firstNonEmptyString(
  ...values: Array<string | undefined>
): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0);
}

export interface McpOAuthAccessTokenSnapshot {
  readonly accessToken: string | null;
  readonly revision: string;
  readonly expiresAt?: string;
  readonly mismatchedBinding?: true;
}

export interface McpOAuthTokenClientOptions {
  readonly authority: McpOAuthTokenAuthority;
  readonly transport: McpOAuthTokenTransport;
  readonly bundledGoogleClientSecret?: () => string | undefined;
  readonly reportFailure?: (
    error: unknown,
    source: McpOAuthTokenFailureSource,
  ) => void;
  readonly now?: () => number;
}

function canonicalUpstreamUrl(definition: McpServerDefinitionData): string {
  return buildCanonicalResourceUrl(definition.url ?? '');
}

export class McpOAuthTokenClient {
  private readonly authority: McpOAuthTokenAuthority;
  private readonly transport: McpOAuthTokenTransport;
  private readonly bundledSecret: () => string | undefined;
  private readonly reportFailure: (
    error: unknown,
    source: McpOAuthTokenFailureSource,
  ) => void;
  private readonly now: () => number;
  private readonly resolutions = new Map<
    string,
    Promise<McpOAuthAccessTokenSnapshot>
  >();
  private readonly retryAfter = new Map<
    string,
    { revision: string; at: number }
  >();

  constructor(options: McpOAuthTokenClientOptions) {
    this.authority = options.authority;
    this.transport = options.transport;
    this.bundledSecret =
      options.bundledGoogleClientSecret ?? ((): undefined => undefined);
    this.reportFailure = options.reportFailure ?? ((): void => undefined);
    this.now = options.now ?? ((): number => Date.now());
  }

  async getValidAccessToken(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal?: AbortSignal,
    observeRevision?: (
      revision: string,
      hasBearer: boolean,
      expiresAt?: string,
    ) => void,
    options?: { preserveMismatchedBinding?: boolean },
  ): Promise<string | null> {
    const token = await this.shared(definition, config, signal);
    signal?.throwIfAborted();
    const revision =
      token.mismatchedBinding && !options?.preserveMismatchedBinding
        ? await this.clearInvalidStoredToken(definition, config, token.revision)
        : token.revision;
    observeRevision?.(revision, Boolean(token.accessToken), token.expiresAt);
    return token.accessToken;
  }

  usableSnapshot(
    current: McpOAuthStoredToken | null,
    definition: McpServerDefinitionData,
  ): McpOAuthAccessTokenSnapshot | null {
    if (
      !current ||
      current.lastError ||
      !current.accessToken ||
      current.upstreamUrl !== canonicalUpstreamUrl(definition) ||
      !isAccessTokenFresh(current.expiresAt)
    )
      return null;
    return {
      accessToken: current.accessToken,
      revision: current.revision,
      ...(current.expiresAt !== undefined
        ? { expiresAt: current.expiresAt }
        : {}),
    };
  }

  private async clearInvalidStoredToken(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    revision: string,
  ): Promise<string> {
    try {
      if (
        await this.authority.clear(definition.id, config.id, {
          expectedRevision: revision,
        })
      )
        return MCP_OAUTH_MISSING_REVISION;
    } catch {}
    return revision;
  }

  private shared(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal?: AbortSignal,
  ): Promise<McpOAuthAccessTokenSnapshot> {
    signal?.throwIfAborted();
    const key = JSON.stringify([
      definition.id,
      config.id,
      definition.url ? buildCanonicalResourceUrl(definition.url) : '',
    ]);
    let operation = this.resolutions.get(key);
    if (!operation) {
      operation = this.resolve(
        definition,
        config,
        AbortSignal.timeout(MCP_OAUTH_HTTP_TIMEOUT_MS),
      );
      this.resolutions.set(key, operation);
      const current = operation;
      void operation
        .finally(() => {
          if (this.resolutions.get(key) === current)
            this.resolutions.delete(key);
        })
        .catch(() => undefined);
    }
    if (!signal) return operation;
    const shared = operation;
    return new Promise((resolve, reject) => {
      const abort = (): void =>
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException('Request canceled', 'AbortError'),
        );
      signal.addEventListener('abort', abort, { once: true });
      void shared
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort));
      if (signal.aborted) abort();
    });
  }

  private async adoptCurrentUsable(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
  ): Promise<McpOAuthAccessTokenSnapshot | null> {
    return this.usableSnapshot(
      await this.authority.read(definition.id, config.id),
      definition,
    );
  }

  private async resolve(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal?: AbortSignal,
  ): Promise<McpOAuthAccessTokenSnapshot> {
    const token = await this.authority.read(definition.id, config.id);
    if (!token)
      return { accessToken: null, revision: MCP_OAUTH_MISSING_REVISION };
    const unavailable = { accessToken: null, revision: token.revision };

    if (token.upstreamUrl !== canonicalUpstreamUrl(definition))
      return { ...unavailable, mismatchedBinding: true };
    if (token.lastError) return unavailable;
    if (isAccessTokenFresh(token.expiresAt))
      return this.usableSnapshot(token, definition) ?? unavailable;
    if (!token.refreshToken) return unavailable;

    const clientId = firstNonEmptyString(
      token.clientId,
      definition.oauth?.clientId,
    );
    const tokenUrl = firstNonEmptyString(
      token.tokenUrl,
      definition.oauth?.tokenUrl,
    );
    if (!clientId || !tokenUrl) return unavailable;
    const tokenUrlRequiresPublicAddress =
      token.tokenUrlRequiresPublicAddress ??
      (token.tokenUrl !== undefined &&
        firstNonEmptyString(definition.oauth?.tokenUrl) === undefined);

    const retryKey = JSON.stringify([
      definition.id,
      config.id,
      token.upstreamUrl,
    ]);
    const retry = this.retryAfter.get(retryKey);
    if (retry?.revision === token.revision && retry.at > this.now())
      throw new McpOAuthRefreshUnavailable(token.revision);
    this.retryAfter.delete(retryKey);
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: token.refreshToken,
    });
    if (token.resource) body.set('resource', token.resource);
    const clientSecret = resolveMcpGoogleOAuthClientSecret(
      definition.oauth?.clientSecret,
      definition.url,
      tokenUrl,
      this.bundledSecret,
    );
    let refreshed: TokenExchangeResult;
    try {
      refreshed = await requestMcpOAuthToken(
        this.transport,
        {
          tokenUrl,
          clientId,
          clientSecret,
          tokenEndpointAuthMethod: clientSecret
            ? (token.tokenEndpointAuthMethod ?? 'client_secret_post')
            : 'none',
          tokenUrlRequiresPublicAddress,
        },
        body,
        signal,
      );
    } catch (error: unknown) {
      this.reportFailure(error, 'mcp.oauth.refresh');
      if (
        error instanceof McpOAuthTokenEndpointError &&
        error.requiresReauthorization
      ) {
        const revision = await this.authority.recordError(
          definition.id,
          config.id,
          error.message,
          {
            upstreamUrl: token.upstreamUrl,
            accessToken: token.accessToken,
            revision: token.revision,
          },
        );
        return revision === undefined
          ? ((await this.adoptCurrentUsable(definition, config)) ?? unavailable)
          : { accessToken: null, revision };
      }
      this.retryAfter.set(retryKey, {
        revision: token.revision,
        at: this.now() + MCP_OAUTH_REFRESH_RETRY_MS,
      });
      throw new McpOAuthRefreshUnavailable(token.revision);
    }
    const revision = await this.authority.save(
      {
        serverId: definition.id,
        configId: config.id,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? token.refreshToken,
        upstreamUrl: canonicalUpstreamUrl(definition),
        clientId,
        authorizationUrl:
          token.authorizationUrl ?? definition.oauth?.authorizationUrl,
        tokenUrl,
        tokenUrlRequiresPublicAddress,
        tokenEndpointAuthMethod: token.tokenEndpointAuthMethod,
        resource: token.resource,
        tokenType: refreshed.tokenType,
        scope: refreshed.scope ?? token.scope,
        expiresAt: refreshed.expiresAt,
        updatedAt: new Date(this.now()).toISOString(),
      },
      {
        expected: token,
        guard: { kind: 'grant', identity: token.grantIdentity },
      },
    );
    if (revision !== undefined) {
      const { accessToken, expiresAt } = refreshed;
      return {
        accessToken:
          accessToken &&
          (expiresAt === undefined || Date.parse(expiresAt) > this.now())
            ? accessToken
            : null,
        revision,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
    }
    return (await this.adoptCurrentUsable(definition, config)) ?? unavailable;
  }
}
