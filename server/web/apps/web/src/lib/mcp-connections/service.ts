import {
  ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED,
  ACCOUNT_MCP_SIGN_IN_UNAVAILABLE,
  accountMcpSignInPath,
  ACCOUNT_MCP_LABEL_MAX_LENGTH,
  isAccountMcpInstanceConfigId,
  type AccountMcpClientSetup,
  type AccountMcpOAuthClientCredentials,
  type UpdateAccountMcpConnectionRequest,
} from '@canopy/protocol/mcp-servers';
import {
  acceptsPinnedEndpoint,
  acceptsPinnedTokenEndpoint,
  clientForRegistration,
} from './pinned-endpoint';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  curatedMcpDesktopOnly,
  curatedMcpProviderOnly,
  isOrganizationShareableMcpServer,
  type CuratedMcpConnectionFields,
  type CuratedMcpOAuthHints,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import {
  buildAuthorizationUrl,
  buildCanonicalResourceUrl,
  createCodeVerifier,
  createOAuthRequestBudget,
  diagnosticUrl,
  discoverOriginAuthorizationServer,
  discoverProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  exchangeAuthorizationCode,
  isTrustedOAuthEndpointPairForResource,
  oauthClientSecretRequired,
  oauthStatusOutcome,
  parseResourceMetadataChallenge,
  registeredTokenEndpointAuthMethod,
  registrationTokenEndpointAuthMethods,
  resolveLocation,
  resourceDiagnosticUrl,
  selectTokenEndpointAuthMethod,
  supportsClientIdMetadataDocument,
  supportsPkceS256,
  withoutAccountChooser,
  type AuthorizationServerMetadata,
  type ClientRegistration,
  registerDynamicClient,
  OAuthError,
  type OAuthAttempt,
  type OAuthAttemptObserver,
  type OAuthAttemptOutcome,
  type RegistrationRefusalReason,
  type OAuthFetch,
  type ProtectedResourceMetadata,
  type TokenEndpointAuthMethod,
} from '@canopy/mcp-oauth-core';
import {
  Prisma,
  type McpConnection,
  type McpConnectionAuthMode,
  type McpOAuthClientRegistration,
} from '../../../generated/client';
import { personalConnectionLockKey } from './connection-lock';
import { prisma } from '@/lib/prisma';
import {
  CLOUD_SELECTIONS_TRANSACTION_OPTIONS,
  removeMcpServerRefFromCloudSelections,
} from '@/lib/cloud/cloud-service';
import { CloudWorkspaceDefaultsConflictError } from '@/lib/cloud/cloud-errors';
import {
  getCuratedMcpConnectionFields,
  listActiveCuratedServers,
  missingCloudUsableCuratedMcpKeys,
} from '@/lib/curated-mcp/catalog-service';
import { encryptSecret, decryptSecret } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { safeReturnPath } from '@/lib/safe-return-path';
import { oauthFetch, validateUpstreamUrl } from './outbound';
import { effectiveDefaultIds } from './default-instance';
import {
  buildMcpConnectionAad,
  encryptTokens,
  mcpConnectionAadFor,
  personalMcpConnectionAadScope,
  registrationAad,
  registrationConfig,
  registrationMetadataJson,
  isRegistrationStale,
  isSuppliedSecretIssuerPinned,
  isClientIdMetadataDocumentRegistration,
  isSuppliedClientRegistration,
  hasRecordedPkceSupport,
  withRecordedPkceSupport,
  evictRejectedRegistration,
  mayUseClientSecret,
  publicConnectionSelect,
  publicConnection,
  type PublicConnection,
} from './vault';
import {
  encryptExtraHeaders,
  parseExtraHeaders,
  refusedExtraHeaderName,
  resolveExtraHeaders,
  type ExtraHeaders,
} from './extra-headers';
import { isEventStreamContentType } from '../plugin-marketplaces/public-https-fetch';
import {
  isMcpSignInAttemptId,
  MCP_OAUTH_FLOW_TTL_MS,
} from './completion-message';
import {
  callbackRedirectUri,
  cloudClientIdMetadataDocumentUrl,
  issuerRedirectKey,
  mcpConnectionsPublicBase,
} from './client-metadata';
import {
  findPlatformClient,
  hasBoundPlatformClient,
  materializePlatformRegistration,
} from './platform-clients';

type User = { id: number };
type Brand = { id: string; displayName: string };
const MAX_CUSTOM_CONNECTIONS_PER_USER = 32;
const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_BEARER_TOKEN_LENGTH = 16384;
const MAX_INITIALIZE_REDIRECTS = 3;
const SIGN_IN_REQUEST_BUDGET = { timeoutMs: 30_000, maxRequests: 24 } as const;
const log = loggerFor('mcp-connections');

function logOAuthFailure(
  message: string,
  classification: string,
  attempts: readonly OAuthAttempt[],
  refusalReason?: RegistrationRefusalReason,
): void {
  log.warn(message, {
    classification,
    ...(refusalReason ? { refusalReason } : {}),
    stage: attempts[attempts.length - 1]?.stage,
    attempts,
  });
}
export interface McpConnectionFlowContext {
  readonly returnTo: string;
  readonly serverKey: string;
  readonly displayName?: string;
  readonly attemptId?: string;
}
export class McpConnectionError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    readonly flow?: McpConnectionFlowContext,
  ) {
    super(code);
  }
}
export class McpInvalidHeadersError extends McpConnectionError {
  constructor(readonly header?: string) {
    super('invalid_headers');
  }
}
export class McpClientCredentialsRequiredError extends McpConnectionError {
  constructor(readonly clientSetup: AccountMcpClientSetup) {
    super(ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED);
  }
}
export class McpSignInUnavailableError extends McpConnectionError {
  constructor(readonly desktopSignIn: boolean) {
    super(ACCOUNT_MCP_SIGN_IN_UNAVAILABLE);
  }
}
export function safeReturnTo(value?: string | null): string {
  return safeReturnPath(value, '/portal/plugins');
}

const SIGN_IN_ATTEMPT_PARAM = 'mcp_attempt';

function storedReturnTo(returnTo?: string, attemptId?: string): string {
  const safe = safeReturnTo(returnTo);
  const target = new URL(safe, 'https://return.invalid');
  const attempt = isMcpSignInAttemptId(attemptId) ? attemptId : null;
  if (attempt === null && !target.searchParams.has(SIGN_IN_ATTEMPT_PARAM))
    return safe;
  if (attempt === null) target.searchParams.delete(SIGN_IN_ATTEMPT_PARAM);
  else target.searchParams.set(SIGN_IN_ATTEMPT_PARAM, attempt);
  return safeReturnTo(`${target.pathname}${target.search}${target.hash}`);
}

function pendingFlowContext(pending: {
  readonly returnTo: string | null;
  readonly serverKey: string;
  readonly connection: { readonly displayName: string };
}): McpConnectionFlowContext {
  const flow = {
    serverKey: pending.serverKey,
    displayName: pending.connection.displayName,
  };
  const returnTo = safeReturnTo(pending.returnTo);
  const target = new URL(returnTo, 'https://return.invalid');
  if (!target.searchParams.has(SIGN_IN_ATTEMPT_PARAM))
    return { returnTo, ...flow };
  const attemptId = target.searchParams.get(SIGN_IN_ATTEMPT_PARAM);
  target.searchParams.delete(SIGN_IN_ATTEMPT_PARAM);
  return {
    returnTo: safeReturnTo(`${target.pathname}${target.search}${target.hash}`),
    ...flow,
    ...(isMcpSignInAttemptId(attemptId) ? { attemptId } : {}),
  };
}

export interface StartConnectionInput {
  user: User;
  brand: Brand;
  serverKey?: string;
  customUrl?: string;
  displayName?: string;
  label?: string;
  endpointUrl?: string;
  configId?: string;
  returnTo?: string;
  attemptId?: string;
  bearerToken?: string;
  oauthClient?: AccountMcpOAuthClientCredentials;
  headers?: Record<string, string>;
  owner?: { readonly organizationId: number };
}

export function newOrganizationConnectionConfigId(): string {
  return `org-${randomBytes(8).toString('hex')}`;
}

export function isOrganizationConnectionConfigId(configId: string): boolean {
  return /^org-[a-z0-9]{1,32}$/.test(configId);
}

export type StartConnectionResult =
  | {
      connection: PublicConnection;
      authorizationUrl?: never;
      signInPath?: never;
      pendingOrganizationConnectionId?: never;
    }
  | {
      authorizationUrl: string;
      signInPath: string;
      connection?: never;
      pendingOrganizationConnectionId?: string;
    };

export interface CompleteCallbackResult {
  returnTo: string;
  serverKey: string;
  displayName?: string;
  attemptId?: string;
}

function validateAuthorizationServer(
  resourceUrl: string,
  metadata: AuthorizationServerMetadata,
): void {
  if (
    !isTrustedOAuthEndpointPairForResource(
      new URL(resourceUrl),
      new URL(metadata.authorizationEndpoint),
      new URL(metadata.tokenEndpoint),
    )
  )
    throw new McpConnectionError('untrusted_authorization_server');
}

function assertSuppliedSecretIssuerPinned(
  entry: { oauthHints?: CuratedMcpOAuthHints } | undefined,
  metadata?: AuthorizationServerMetadata,
): void {
  if (!isSuppliedSecretIssuerPinned(entry, metadata))
    throw new McpConnectionError('untrusted_authorization_server');
}

function endpointOptionFor<T extends { url: string }>(
  options: readonly T[],
  upstreamUrl: string,
): T | undefined {
  const parse = (url: string): URL | null => {
    try {
      return new URL(
        buildCanonicalResourceUrl(validateUpstreamUrl(url).toString()),
      );
    } catch {
      return null;
    }
  };
  const stored = parse(upstreamUrl);
  if (!stored) return undefined;
  const candidates = options.flatMap((option): Array<[T, URL]> => {
    const parsed = parse(option.url);
    return parsed ? [[option, parsed]] : [];
  });
  const withoutTrailingSlash = (url: URL): string =>
    `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
  const pick = (matches: (url: URL) => boolean): T | undefined => {
    const found = candidates.filter(([, url]): boolean => matches(url));
    return found.length === 1 ? found[0][0] : undefined;
  };
  return (
    candidates.find(
      ([, url]): boolean => url.toString() === stored.toString(),
    )?.[0] ??
    pick(
      (url): boolean =>
        withoutTrailingSlash(url) === withoutTrailingSlash(stored),
    ) ??
    pick((url): boolean => url.origin === stored.origin)
  );
}

function resolveOmittedEndpoint(
  options: readonly { url: string }[],
  upstreamUrl: string | undefined,
): string {
  const retained = upstreamUrl
    ? endpointOptionFor(options, upstreamUrl)
    : undefined;
  if (retained) return retained.url;
  if (options.length === 1) return options[0].url;
  throw new McpConnectionError('endpoint_required');
}

type RegistrationRefusal =
  | {
      readonly classification: 'registration_refused';
      readonly reason: RegistrationRefusalReason;
    }
  | { readonly classification: 'registration_unavailable' };

const REGISTRATION_UNAVAILABLE: RegistrationRefusal = {
  classification: 'registration_unavailable',
};

function desktopSignsIn(
  entry: CuratedMcpServerEntry,
  refusal: RegistrationRefusal,
): boolean {
  if (entry.oauthHints?.clientId) return true;
  return (
    refusal.classification === 'registration_refused' &&
    refusal.reason === 'partner_only'
  );
}

async function curatedSignInUnavailable(
  entry: CuratedMcpServerEntry,
  userId: number,
): Promise<boolean> {
  if (entry.requiredConfigFields?.length) return false;
  if (await hasBoundPlatformClient(entry)) return false;
  const connections = await prisma.mcpConnection.findMany({
    where: {
      userId,
      serverKey: entry.key,
      clientRegistration: { is: { source: 'SUPPLIED' } },
    },
    select: { clientRegistration: true },
  });
  return !connections.some(
    ({ clientRegistration }): boolean =>
      clientRegistration !== null &&
      isSuppliedClientRegistration(clientRegistration),
  );
}

async function resolveRegistration(
  issuer: string,
  publicBase: string,
  brand: Brand,
  resourceUrl: string,
  entry: CuratedMcpServerEntry | undefined,
  fetch: OAuthFetch,
  userId: number,
  suppliedClient?: AccountMcpOAuthClientCredentials,
  platformClientRequired = false,
): Promise<McpOAuthClientRegistration> {
  if (!suppliedClient) {
    const platformClient = await findPlatformClient(entry, issuer);
    if (!platformClient && platformClientRequired)
      throw new McpConnectionError('configuration_required');
    if (platformClient) {
      const outcome = await materializePlatformRegistration(
        platformClient,
        publicBase,
        (platformIssuer) =>
          discoverUsableAuthorizationServer(platformIssuer, resourceUrl, fetch),
      );
      if ('refusal' in outcome) throw new McpConnectionError(outcome.refusal);
      return outcome.registration;
    }
  }
  const redirectOrigin = new URL(publicBase).origin;
  const where = {
    authServerIssuer_redirectOrigin: {
      authServerIssuer: issuer,
      redirectOrigin,
    },
  };
  const existing = suppliedClient
    ? null
    : await prisma.$transaction(
        async (tx): Promise<McpOAuthClientRegistration | null> =>
          tx.mcpOAuthClientRegistration.findUnique({
            where,
          }),
      );
  if (existing && !isRegistrationStale(existing)) {
    if (hasRecordedPkceSupport(existing)) return existing;
    const checked = await discoverUsableAuthorizationServer(
      issuer,
      resourceUrl,
      fetch,
    );
    return prisma.mcpOAuthClientRegistration.update({
      where: { id: existing.id },
      data: {
        metadata: withRecordedPkceSupport(
          existing,
          checked.codeChallengeMethodsSupported ?? [],
        ),
      },
    });
  }

  const metadata = await discoverUsableAuthorizationServer(
    issuer,
    resourceUrl,
    fetch,
  );
  const clientIdMetadataDocumentUrl =
    !suppliedClient && supportsClientIdMetadataDocument(metadata)
      ? cloudClientIdMetadataDocumentUrl(publicBase, brand.id)
      : null;
  const redirectUri = callbackRedirectUri(publicBase, metadata);
  const clientSetupRefusal = async (
    refusal?: RegistrationRefusal,
  ): Promise<McpConnectionError> => {
    if (!selectTokenEndpointAuthMethod(metadata, true))
      return new McpConnectionError('unsupported_configuration');
    if (refusal && entry && (await curatedSignInUnavailable(entry, userId))) {
      const desktopSignIn = desktopSignsIn(entry, refusal);
      log.info('MCP sign-in unavailable for a catalog server', {
        classification: refusal.classification,
        ...(refusal.classification === 'registration_refused'
          ? { refusalReason: refusal.reason }
          : {}),
        serverKey: entry.key,
        issuer: diagnosticUrl(metadata.issuer),
        registrationEndpoint: Boolean(metadata.registrationEndpoint),
        desktopSignIn,
      });
      return new McpSignInUnavailableError(desktopSignIn);
    }
    return new McpClientCredentialsRequiredError({
      redirectUri,
      issuer: metadata.issuer,
      clientSecretRequired: oauthClientSecretRequired(metadata),
      clientSecretAccepted: isSuppliedSecretIssuerPinned(entry, metadata),
      ...(entry?.docsUrl ? { docsUrl: entry.docsUrl } : {}),
      registrationRefused: refusal?.classification === 'registration_refused',
    });
  };
  let client: ClientRegistration;
  let tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  if (suppliedClient) {
    const method = selectTokenEndpointAuthMethod(
      metadata,
      Boolean(suppliedClient.clientSecret),
    );
    if (!method) throw await clientSetupRefusal();
    tokenEndpointAuthMethod = method;
    client = {
      clientId: suppliedClient.clientId,
      ...(method === 'none'
        ? {}
        : { clientSecret: suppliedClient.clientSecret }),
    };
  } else if (clientIdMetadataDocumentUrl) {
    client = { clientId: clientIdMetadataDocumentUrl };
    tokenEndpointAuthMethod = 'none';
  } else {
    const methods = registrationTokenEndpointAuthMethods(metadata);
    const registered =
      metadata.registrationEndpoint && methods.length > 0
        ? await registerClient(
            {
              registrationEndpoint: metadata.registrationEndpoint,
              redirectUri,
              clientName: brand.displayName,
            },
            methods,
            fetch,
          )
        : REGISTRATION_UNAVAILABLE;
    if ('classification' in registered)
      throw await clientSetupRefusal(registered);
    client = registered;
    tokenEndpointAuthMethod = registeredTokenEndpointAuthMethod(
      client,
      metadata,
    );
  }
  const secret = client.clientSecret
    ? encryptSecret(client.clientSecret, registrationAad(issuer))
    : null;

  const shared = !suppliedClient && !clientIdMetadataDocumentUrl;
  return prisma.$transaction(
    async (tx): Promise<McpOAuthClientRegistration> => {
      if (shared) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-registration:${JSON.stringify([issuer, redirectOrigin])}`}, 0))`;
        const winner = await tx.mcpOAuthClientRegistration.findUnique({
          where,
        });
        if (winner && !isRegistrationStale(winner)) return winner;
        if (winner)
          await tx.mcpOAuthClientRegistration.updateMany({
            where: { id: winner.id, redirectOrigin: { not: null } },
            data: { redirectOrigin: null },
          });
      }
      return tx.mcpOAuthClientRegistration.create({
        data: {
          authServerIssuer: issuer,
          redirectOrigin: shared ? redirectOrigin : null,
          source: suppliedClient
            ? 'SUPPLIED'
            : clientIdMetadataDocumentUrl
              ? 'METADATA_DOCUMENT'
              : 'DYNAMIC',
          clientId: client.clientId,
          clientSecretEnc: secret?.envelope,
          clientSecretExpiresAt: client.clientSecretExpiresAt ?? null,
          tokenKeyVersion: secret?.keyVersion,
          redirectUri,
          metadata: registrationMetadataJson(
            metadata,
            tokenEndpointAuthMethod,
            { clientIdMetadataDocument: Boolean(clientIdMetadataDocumentUrl) },
          ),
        },
      });
    },
  );
}

async function discoverUsableAuthorizationServer(
  issuer: string,
  resourceUrl: string,
  fetch: OAuthFetch,
): Promise<AuthorizationServerMetadata> {
  const attempts: OAuthAttempt[] = [];
  let metadata: AuthorizationServerMetadata | null;
  try {
    metadata = await discoverAuthorizationServerMetadata(issuer, fetch, {
      observe: (attempt): void => {
        attempts.push(attempt);
      },
    });
  } catch (error) {
    if (error instanceof OAuthError)
      logOAuthFailure(
        'MCP authorization server discovery failed',
        error.code,
        attempts,
      );
    throw error;
  }
  if (!metadata) {
    logOAuthFailure(
      'MCP authorization server discovery failed',
      'authorization_server_unavailable',
      attempts,
    );
    throw new McpConnectionError('authorization_server_unavailable');
  }
  validateAuthorizationServer(resourceUrl, metadata);
  if (!supportsPkceS256(metadata)) {
    log.warn('MCP authorization server does not advertise PKCE', {
      classification: 'unsupported_pkce',
      issuer: diagnosticUrl(metadata.issuer),
      codeChallengeMethodsListed:
        metadata.codeChallengeMethodsSupported !== undefined,
    });
    throw new McpConnectionError('unsupported_pkce');
  }
  return metadata;
}

async function registerClient(
  input: {
    registrationEndpoint: string;
    redirectUri: string;
    clientName: string;
  },
  methods: readonly TokenEndpointAuthMethod[],
  fetch: OAuthFetch,
): Promise<ClientRegistration | RegistrationRefusal> {
  const attempts: OAuthAttempt[] = [];
  const refusedMethods: TokenEndpointAuthMethod[] = [];
  const record = (error: OAuthError): void => {
    if (error.attempt) attempts.push(error.attempt);
  };
  for (const tokenEndpointAuthMethod of methods) {
    const request = { ...input, tokenEndpointAuthMethod, fetch };
    try {
      const client = await registerDynamicClient(request).catch(
        async (error: unknown): Promise<ClientRegistration> => {
          if (!(error instanceof OAuthError) || error.code !== 'invalid_client')
            throw error;
          record(error);
          return registerDynamicClient(request);
        },
      );
      if (refusedMethods.length > 0)
        log.info('MCP client registered after refused methods', {
          registeredMethod: tokenEndpointAuthMethod,
          refusedMethods,
          attempts,
        });
      return client;
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      record(error);
      const classification =
        error.code === 'invalid_client'
          ? 'registration_unavailable'
          : error.code;
      if (classification === 'registration_refused') {
        const reason = error.refusalReason ?? 'policy';
        logOAuthFailure(
          'MCP client registration failed',
          classification,
          attempts,
          reason,
        );
        return { classification, reason };
      }
      if (classification !== 'registration_unavailable') {
        logOAuthFailure(
          'MCP client registration failed',
          classification,
          attempts,
        );
        throw error;
      }
      refusedMethods.push(tokenEndpointAuthMethod);
    }
  }
  logOAuthFailure(
    'MCP client registration failed',
    'registration_unavailable',
    attempts,
  );
  return REGISTRATION_UNAVAILABLE;
}

function isInitializeResult(payload: unknown, id: number): boolean {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    'jsonrpc' in payload &&
    payload.jsonrpc === '2.0' &&
    'id' in payload &&
    payload.id === id &&
    !('error' in payload) &&
    'result' in payload &&
    payload.result &&
    typeof payload.result === 'object' &&
    !Array.isArray(payload.result) &&
    'protocolVersion' in payload.result &&
    typeof payload.result.protocolVersion === 'string' &&
    'capabilities' in payload.result &&
    payload.result.capabilities &&
    typeof payload.result.capabilities === 'object' &&
    !Array.isArray(payload.result.capabilities),
  );
}

async function readInitializeEvent(
  response: Response,
  id: number,
): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  let data: string[] = [];
  let skipLf = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return null;
      const text = decoder.decode(chunk.value, { stream: true });
      for (const character of text) {
        if (skipLf) {
          skipLf = false;
          if (character === '\n') continue;
        }
        if (character !== '\r' && character !== '\n') {
          line += character;
          continue;
        }
        skipLf = character === '\r';
        if (line === '' && data.length > 0) {
          const payload: unknown = JSON.parse(data.join('\n'));
          data = [];
          if (
            payload &&
            typeof payload === 'object' &&
            'jsonrpc' in payload &&
            payload.jsonrpc === '2.0' &&
            'id' in payload &&
            payload.id === id &&
            ('result' in payload || 'error' in payload)
          )
            return payload;
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
        line = '';
      }
    }
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

async function initializePayload(response: Response): Promise<unknown> {
  try {
    return isEventStreamContentType(response.headers.get('content-type'))
      ? await readInitializeEvent(response, 1)
      : JSON.parse(await response.text());
  } catch {
    return null;
  }
}

function initializeRedirectTarget(
  response: Response,
  url: URL,
): URL | 'unsafe_url' | 'unusable' {
  const location = response.headers.get('location');
  const next = location === null ? null : resolveLocation(location, url);
  if (!next) return 'unusable';
  return next.origin === url.origin ? next : 'unsafe_url';
}

type InitializeProbe =
  | { readonly kind: 'connected'; readonly url: string }
  | {
      readonly kind: 'challenged';
      readonly url: string;
      readonly resourceMetadataUrl?: string;
    }
  | { readonly kind: 'refused' };

async function probeInitialize(
  resourceUrl: string,
  extraHeaders: ExtraHeaders,
  observe: OAuthAttemptObserver,
  fetch: OAuthFetch,
): Promise<InitializeProbe> {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json');
  headers.set('Accept', 'application/json, text/event-stream');
  const request = {
    method: 'POST',
    headers: Object.fromEntries(headers),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mcp-oauth-broker', version: '1' },
      },
    }),
  };
  let url = new URL(resourceUrl);
  const refuse = (
    outcome: OAuthAttemptOutcome,
    status?: number,
  ): InitializeProbe => {
    observe({
      stage: 'initialize',
      url: resourceDiagnosticUrl(url),
      outcome,
      ...(status === undefined ? {} : { status }),
    });
    return { kind: 'refused' };
  };
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = await fetch(url.toString(), request);
    } catch {
      return refuse('unavailable');
    }
    if (response.status === 307 || response.status === 308) {
      await response.body?.cancel();
      const next = initializeRedirectTarget(response, url);
      if (typeof next === 'string') return refuse(next, response.status);
      if (redirects === MAX_INITIALIZE_REDIRECTS)
        return refuse('unusable', response.status);
      url = next;
      continue;
    }
    if (response.status === 401) {
      await response.body?.cancel();
      const resourceMetadataUrl = parseResourceMetadataChallenge(
        response.headers.get('www-authenticate'),
      );
      return {
        kind: 'challenged',
        url: url.toString(),
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
      };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return refuse(oauthStatusOutcome(response.status), response.status);
    }
    return isInitializeResult(await initializePayload(response), 1)
      ? { kind: 'connected', url: url.toString() }
      : refuse('unusable', response.status);
  }
}

interface DiscoveredAuth {
  readonly metadata: ProtectedResourceMetadata | null;
  readonly upstreamUrl: string;
}

async function withSignInRequestBudget<T>(
  run: (fetch: OAuthFetch) => Promise<T>,
): Promise<T> {
  const budget = createOAuthRequestBudget(oauthFetch, SIGN_IN_REQUEST_BUDGET);
  try {
    return await run(budget.fetch);
  } finally {
    budget.dispose();
  }
}

async function originAuthorizationServer(
  upstreamUrl: string,
  fetch: OAuthFetch,
  observe: OAuthAttemptObserver,
): Promise<ProtectedResourceMetadata | null> {
  try {
    return await discoverOriginAuthorizationServer(upstreamUrl, fetch, {
      observe,
    });
  } catch (error) {
    if (error instanceof OAuthError && error.code === 'transient') return null;
    throw error;
  }
}

async function discoverAuth(
  resourceUrl: string,
  extraHeaders: ExtraHeaders,
  fetch: OAuthFetch,
): Promise<DiscoveredAuth> {
  const attempts: OAuthAttempt[] = [];
  const observe = (attempt: OAuthAttempt): void => {
    attempts.push(attempt);
  };
  let challenged = false;
  try {
    const wellKnown = await discoverProtectedResourceMetadata(
      resourceUrl,
      fetch,
      { observe },
    );
    if (wellKnown) return { metadata: wellKnown, upstreamUrl: resourceUrl };
    const probe = await probeInitialize(
      resourceUrl,
      extraHeaders,
      observe,
      fetch,
    );
    if (probe.kind === 'connected')
      return {
        metadata: null,
        upstreamUrl: buildCanonicalResourceUrl(probe.url),
      };
    if (probe.kind === 'challenged') {
      challenged = true;
      const upstreamUrl = buildCanonicalResourceUrl(probe.url);
      const metadata =
        (probe.resourceMetadataUrl === undefined
          ? null
          : await discoverProtectedResourceMetadata(upstreamUrl, fetch, {
              resourceMetadataUrl: probe.resourceMetadataUrl,
              observe,
            })) ??
        (await originAuthorizationServer(upstreamUrl, fetch, observe));
      if (metadata) return { metadata, upstreamUrl };
    }
  } catch (error) {
    if (error instanceof OAuthError)
      logOAuthFailure('MCP OAuth discovery failed', error.code, attempts);
    throw error;
  }
  const unreachable =
    !challenged &&
    attempts.length > 0 &&
    attempts.every((attempt): boolean => attempt.outcome === 'unavailable');
  logOAuthFailure(
    'MCP OAuth discovery failed',
    unreachable ? 'transient' : 'discovery_failed',
    attempts,
  );
  throw unreachable
    ? new OAuthError('transient')
    : new McpConnectionError('discovery_failed');
}

function firstNonEmptyScopes(
  ...candidates: Array<string[] | undefined>
): string[] | undefined {
  return candidates.find(
    (scopes): scopes is string[] => scopes !== undefined && scopes.length > 0,
  );
}

type ConnectionScope = { userId: number; serverKey: string; configId: string };

function organizationConnectionLockKey(
  organizationId: number,
  serverKey: string,
  configId: string,
): string {
  return `mcp-connection-org:${JSON.stringify([organizationId, serverKey, configId])}`;
}

export async function lockOrganizationConnection(
  tx: Prisma.TransactionClient,
  row: Pick<McpConnection, 'ownerOrganizationId' | 'serverKey' | 'configId'>,
): Promise<void> {
  if (row.ownerOrganizationId === null) return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationConnectionLockKey(row.ownerOrganizationId, row.serverKey, row.configId)}, 0))`;
}

function connectionLockKey(scope: ConnectionScope): string {
  return personalConnectionLockKey(scope);
}

function connectionRowLockKey(
  row: Pick<
    McpConnection,
    'userId' | 'ownerOrganizationId' | 'serverKey' | 'configId'
  >,
): string {
  return row.ownerOrganizationId === null
    ? `mcp-connection:${JSON.stringify([row.userId, row.serverKey, row.configId])}`
    : organizationConnectionLockKey(
        row.ownerOrganizationId,
        row.serverKey,
        row.configId,
      );
}

function defaultLockKey(scope: ConnectionScope): string {
  return `mcp-connection-default:${JSON.stringify([scope.userId, scope.serverKey])}`;
}

function isValidBearerToken(token: string): boolean {
  return token.trim() !== '' && token.length <= MAX_BEARER_TOKEN_LENGTH;
}

function isSameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

const CONNECTION_SNAPSHOT_SELECT = {
  id: true,
  version: true,
  upstreamUrl: true,
  extraHeadersEnc: true,
  displayName: true,
} as const;

type ConnectionSnapshot = Pick<
  McpConnection,
  keyof typeof CONNECTION_SNAPSHOT_SELECT
>;

function isSameConnectionState(
  decided: ConnectionSnapshot | null,
  current: ConnectionSnapshot | null,
  { writesName }: { writesName: boolean },
): boolean {
  if (decided === null || current === null) return decided === current;
  return (
    current.id === decided.id &&
    current.version === decided.version &&
    current.upstreamUrl === decided.upstreamUrl &&
    current.extraHeadersEnc === decided.extraHeadersEnc &&
    (!writesName || current.displayName === decided.displayName)
  );
}

function storedExtraHeaders(connection: McpConnection): ExtraHeaders {
  try {
    return resolveExtraHeaders(connection);
  } catch {
    throw new McpConnectionError('mcp_extra_headers_unavailable', 502);
  }
}

async function assertCustomConnectionCapacity(
  client: Pick<Prisma.TransactionClient, 'mcpConnection'>,
  userId: number,
  connectionId?: number,
): Promise<void> {
  const count = await client.mcpConnection.count({
    where: {
      userId,
      kind: 'CUSTOM',
      status: { not: 'DISCONNECTED' },
      ...(connectionId === undefined ? {} : { id: { not: connectionId } }),
    },
  });
  if (count >= MAX_CUSTOM_CONNECTIONS_PER_USER)
    throw new McpConnectionError('connection_limit_reached', 409);
}

function curatedCloudRefusal(
  entry: CuratedMcpConnectionFields,
): 'unsupported_provider' | 'desktop_only' | null {
  if (curatedMcpProviderOnly(entry)) return 'unsupported_provider';
  if (curatedMcpDesktopOnly(entry)) return 'desktop_only';
  return null;
}

async function assertCuratedCloudUsable(
  row: Pick<McpConnection, 'kind' | 'serverKey'>,
  fail: (code: string) => McpConnectionError = (code) =>
    new McpConnectionError(code),
): Promise<void> {
  if (row.kind !== 'CURATED') return;
  const fields = await getCuratedMcpConnectionFields(row.serverKey);
  const refusal = fields ? curatedCloudRefusal(fields) : null;
  if (refusal) throw fail(refusal);
}

export async function startConnection(
  input: StartConnectionInput,
): Promise<StartConnectionResult> {
  if (Boolean(input.serverKey) === Boolean(input.customUrl))
    throw new McpConnectionError('invalid_server');
  const owner = input.owner;
  if (owner) {
    if (!input.serverKey || input.serverKey.startsWith('custom:'))
      throw new McpConnectionError('invalid_server');
    if (!isOrganizationShareableMcpServer(input.serverKey))
      throw new McpConnectionError('server_not_found', 404);
  }
  if (
    owner &&
    input.configId !== undefined &&
    !isOrganizationConnectionConfigId(input.configId)
  )
    throw new McpConnectionError('invalid_config');
  const configId =
    input.configId ?? (owner ? newOrganizationConnectionConfigId() : 'default');
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(configId))
    throw new McpConnectionError('invalid_config');
  if (input.bearerToken !== undefined && !isValidBearerToken(input.bearerToken))
    throw new McpConnectionError('invalid_token');
  if (
    input.oauthClient &&
    (input.bearerToken !== undefined ||
      !input.oauthClient.clientId.trim() ||
      input.oauthClient.clientId.length > 4096 ||
      (input.oauthClient.clientSecret !== undefined &&
        (!input.oauthClient.clientSecret.trim() ||
          input.oauthClient.clientSecret.length > 16384)))
  )
    throw new McpConnectionError('invalid_oauth_client');
  let extraHeaders: ExtraHeaders | undefined;
  if (input.headers !== undefined) {
    const parsed = input.customUrl ? parseExtraHeaders(input.headers) : null;
    if (!parsed)
      throw new McpInvalidHeadersError(
        input.customUrl ? refusedExtraHeaderName(input.headers) : undefined,
      );
    extraHeaders = parsed;
  }
  const brand = await prisma.brand.findUnique({
    where: { key: input.brand.id },
  });
  if (!brand) throw new McpConnectionError('brand_not_found', 404);
  let entry: CuratedMcpServerEntry | undefined;
  let existingCustom: McpConnection | null = null;
  let platformClientRequired = false;
  if (input.serverKey?.startsWith('custom:')) {
    existingCustom = await prisma.mcpConnection.findFirst({
      where: {
        userId: input.user.id,
        serverKey: input.serverKey,
        configId,
        kind: 'CUSTOM',
      },
    });
    if (!existingCustom) throw new McpConnectionError('server_not_found', 404);
  } else if (input.serverKey) {
    entry = (await listActiveCuratedServers(input.brand.id)).find(
      (server) => server.key === input.serverKey,
    );
    if (!entry) throw new McpConnectionError('server_not_found', 404);
    const refusal = curatedCloudRefusal(entry);
    if (refusal) throw new McpConnectionError(refusal);
    for (const field of entry.requiredConfigFields ?? []) {
      if (
        field.kind !== 'oauth-client-id' &&
        field.kind !== 'oauth-client-secret'
      )
        throw new McpConnectionError('unsupported_configuration');
      if (input.bearerToken !== undefined || platformClientRequired) continue;
      if (
        field.kind === 'oauth-client-id'
          ? input.oauthClient?.clientId
          : input.oauthClient?.clientSecret
      )
        continue;
      if (input.oauthClient || !(await hasBoundPlatformClient(entry)))
        throw new McpConnectionError('configuration_required');
      platformClientRequired = true;
    }
  }
  if (
    input.endpointUrl !== undefined &&
    !acceptsPinnedEndpoint(entry, input.endpointUrl)
  )
    throw new McpConnectionError('invalid_url');
  if (
    input.oauthClient?.tokenEndpoint !== undefined &&
    !acceptsPinnedTokenEndpoint(entry, input.oauthClient.tokenEndpoint)
  )
    throw new McpConnectionError('invalid_url');
  if (!entry)
    await assertCustomConnectionCapacity(
      prisma,
      input.user.id,
      existingCustom?.id,
    );
  const serverKey =
    entry?.key ?? existingCustom?.serverKey ?? `custom:${randomUUID()}`;
  const scope = { userId: input.user.id, serverKey, configId };
  const aad = buildMcpConnectionAad(scope);
  const ownerScope = owner
    ? {
        ownerType: 'ORGANIZATION' as const,
        userId: null,
        ownerOrganizationId: owner.organizationId,
        serverKey,
        configId,
      }
    : personalMcpConnectionAadScope(scope);
  const lockKey = owner
    ? organizationConnectionLockKey(owner.organizationId, serverKey, configId)
    : connectionLockKey(scope);
  const rowWhere = owner
    ? {
        ownerType: 'ORGANIZATION' as const,
        ownerOrganizationId: owner.organizationId,
        serverKey,
        configId,
      }
    : { userId: input.user.id, serverKey, configId };
  const decidedAgainst: ConnectionSnapshot | null =
    existingCustom ??
    (entry
      ? await prisma.mcpConnection.findFirst({
          where: rowWhere,
          select: CONNECTION_SNAPSHOT_SELECT,
        })
      : null);
  if (owner && input.configId !== undefined && !decidedAgainst)
    throw new McpConnectionError('not_found', 404);
  const endpointUrl =
    entry?.urlOptions?.length && input.endpointUrl === undefined
      ? resolveOmittedEndpoint(entry.urlOptions, decidedAgainst?.upstreamUrl)
      : input.endpointUrl;
  let requestedUrl: string;
  try {
    requestedUrl = buildCanonicalResourceUrl(
      validateUpstreamUrl(
        endpointUrl ??
          entry?.url ??
          existingCustom?.upstreamUrl ??
          input.customUrl ??
          '',
      ).toString(),
    );
  } catch {
    throw new McpConnectionError('invalid_url');
  }
  if (input.oauthClient?.clientSecret) assertSuppliedSecretIssuerPinned(entry);
  const publicBase = await mcpConnectionsPublicBase();
  const { metadata, resourceUrl, issuer, registration } =
    await withSignInRequestBudget(async (fetch) => {
      const discovered = input.bearerToken
        ? null
        : await discoverAuth(
            requestedUrl,
            extraHeaders ??
              (existingCustom ? storedExtraHeaders(existingCustom) : {}),
            fetch,
          );
      const discoveredMetadata = discovered?.metadata ?? null;
      const upstreamUrl = discovered?.upstreamUrl ?? requestedUrl;
      const discoveredIssuer = discoveredMetadata?.authorizationServers[0];
      if (input.oauthClient && !discoveredIssuer)
        throw new McpConnectionError('oauth_unavailable');
      if (platformClientRequired && !discoveredIssuer)
        throw new McpConnectionError('configuration_required');
      return {
        metadata: discoveredMetadata,
        resourceUrl: upstreamUrl,
        issuer: discoveredIssuer,
        registration: discoveredIssuer
          ? await resolveRegistration(
              discoveredIssuer,
              publicBase,
              input.brand,
              upstreamUrl,
              entry,
              fetch,
              input.user.id,
              clientForRegistration(input.oauthClient),
              platformClientRequired,
            )
          : null,
      };
    });
  const tokenResource = metadata?.resource ?? resourceUrl;
  const oauth = registration ? registrationConfig(registration) : null;
  const state = createCodeVerifier();
  const verifier = createCodeVerifier();
  let authorizationUrl: string | null = null;
  try {
    if (oauth) {
      validateAuthorizationServer(resourceUrl, oauth);
      if (input.oauthClient?.clientSecret)
        assertSuppliedSecretIssuerPinned(entry, oauth);
      if (oauth.redirectUri !== callbackRedirectUri(publicBase, oauth))
        throw new McpConnectionError('unsupported_redirect');
      authorizationUrl = await buildAuthorizationUrl({
        ...oauth,
        resource: tokenResource,
        state,
        codeVerifier: verifier,
        scopes: firstNonEmptyScopes(
          entry?.oauthHints?.scopes,
          metadata?.scopesSupported,
          oauth.scopesSupported,
        ),
        selectAccount: isAccountMcpInstanceConfigId(configId),
      });
    }
  } catch (error) {
    if (registration?.redirectOrigin === null)
      await deleteUnreferencedPrivateRegistration(prisma, registration.id);
    throw error;
  }
  const bearer = input.bearerToken
    ? encryptSecret(input.bearerToken, mcpConnectionAadFor(ownerScope))
    : null;
  const authMode: McpConnectionAuthMode = registration
    ? 'OAUTH'
    : bearer
      ? 'BEARER'
      : 'NONE';
  const encryptedVerifier = registration ? encryptSecret(verifier, aad) : null;
  const chosenName = entry?.name ?? input.displayName;
  const data = {
    brandId: brand.id,
    kind: entry ? ('CURATED' as const) : ('CUSTOM' as const),
    upstreamUrl: resourceUrl,
    resourceUrl: tokenResource,
    authMode,
    authServerIssuer: issuer ?? null,
    clientRegistrationId: registration?.id ?? null,
    accessTokenEnc: null,
    refreshTokenEnc: null,
    bearerTokenEnc: bearer?.envelope ?? null,
    tokenKeyVersion: bearer?.keyVersion ?? null,
    status: registration ? ('PENDING' as const) : ('CONNECTED' as const),
    expiresAt: null,
    scope: null,
    lastError: null,
    refreshRetryAt: null,
    lastRefreshAt: null,
    connectedAt: registration ? null : new Date(),
  };
  const runUpsert = (): Promise<McpConnection> =>
    prisma.$transaction(async (tx): Promise<McpConnection> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      if (owner)
        await holdOrganizationAdminRole(
          tx,
          owner.organizationId,
          input.user.id,
        );
      if (!entry) {
        await tx.$executeRaw`SELECT id FROM users WHERE id = ${input.user.id} FOR UPDATE`;
        await assertCustomConnectionCapacity(
          tx,
          input.user.id,
          existingCustom?.id,
        );
      }
      if (owner)
        await tx.$queryRaw`
          SELECT id FROM mcp_connections
          WHERE owner_type = 'ORGANIZATION'
            AND owner_organization_id = ${owner.organizationId}
            AND server_key = ${serverKey}
            AND config_id = ${configId}
          FOR UPDATE
        `;
      else
        await tx.$queryRaw`
          SELECT id FROM mcp_connections
          WHERE user_id = ${scope.userId}
            AND server_key = ${scope.serverKey}
            AND config_id = ${scope.configId}
          FOR UPDATE
        `;
      const previous = await tx.mcpConnection.findFirst({
        where: rowWhere,
        select: { clientRegistrationId: true, ...CONNECTION_SNAPSHOT_SELECT },
      });
      if (
        !isSameConnectionState(decidedAgainst, previous, {
          writesName: chosenName !== undefined,
        })
      )
        throw new McpConnectionError('connection_busy', 409);
      if (
        previous?.extraHeadersEnc &&
        !isSameOrigin(previous.upstreamUrl, resourceUrl)
      )
        throw new McpConnectionError('connection_busy', 409);
      const created = {
        ...data,
        displayName: chosenName ?? new URL(resourceUrl).hostname,
        label: input.label ?? null,
        ...encryptExtraHeaders(ownerScope, extraHeaders),
        routeId: randomBytes(16).toString('base64url'),
        version: 1,
      };
      const updated = {
        ...data,
        ...(chosenName === undefined ? {} : { displayName: chosenName }),
        ...(input.label === undefined ? {} : { label: input.label }),
        version: { increment: 1 },
      };
      const row = owner
        ? previous
          ? await tx.mcpConnection.update({
              where: { id: previous.id },
              data: updated,
            })
          : await tx.mcpConnection.create({
              data: {
                ...created,
                ownerType: 'ORGANIZATION',
                ownerOrganizationId: owner.organizationId,
                connectedByUserId: input.user.id,
                serverKey,
                configId,
              },
            })
        : await tx.mcpConnection.upsert({
            where: { userId_serverKey_configId: scope },
            create: {
              ...scope,
              ...data,
              displayName: chosenName ?? new URL(resourceUrl).hostname,
              label: input.label ?? null,
              ...encryptExtraHeaders(
                personalMcpConnectionAadScope(scope),
                extraHeaders,
              ),
              routeId: randomBytes(16).toString('base64url'),
              version: 1,
            },
            update: {
              ...data,
              ...(chosenName === undefined ? {} : { displayName: chosenName }),
              ...(input.label === undefined ? {} : { label: input.label }),
              version: { increment: 1 },
            },
          });
      if (
        previous?.clientRegistrationId &&
        previous.clientRegistrationId !== row.clientRegistrationId
      )
        await deleteUnreferencedPrivateRegistration(
          tx,
          previous.clientRegistrationId,
        );
      await tx.mcpOAuthPendingFlow.deleteMany({
        where: { connectionId: row.id },
      });
      if (registration && oauth && encryptedVerifier)
        await tx.mcpOAuthPendingFlow.create({
          data: {
            ...scope,
            state,
            codeVerifier: encryptedVerifier.envelope,
            tokenKeyVersion: encryptedVerifier.keyVersion,
            resourceUrl: tokenResource,
            authorizationServerIssuer: oauth.issuer,
            authorizationResponseIssParameterSupported:
              oauth.authorizationResponseIssParameterSupported,
            connectionId: row.id,
            connectionVersion: row.version,
            expiresAt: new Date(Date.now() + MCP_OAUTH_FLOW_TTL_MS),
            returnTo: storedReturnTo(input.returnTo, input.attemptId),
            authorizationUrl,
          },
        });
      return row;
    });
  let connection: McpConnection;
  try {
    connection = await runUpsert();
  } catch (error) {
    if (registration?.redirectOrigin === null)
      await deleteUnreferencedPrivateRegistration(prisma, registration.id);
    throw error;
  }
  if (authorizationUrl === null)
    return {
      connection: owner
        ? publicConnection(
            await prisma.mcpConnection.findUniqueOrThrow({
              where: { id: connection.id },
              select: publicConnectionSelect,
            }),
          )
        : await getConnection(input.user, connection.externalId),
    };
  return {
    authorizationUrl,
    signInPath: accountMcpSignInPath(state),
    ...(owner
      ? { pendingOrganizationConnectionId: connection.externalId }
      : {}),
  };
}

async function holdOrganizationAdminRole(
  tx: Prisma.TransactionClient,
  organizationId: number,
  userId: number,
): Promise<void> {
  const held = await tx.$queryRaw<{ role: string }[]>`
    SELECT role FROM organization_users
    WHERE organization_id = ${organizationId}
      AND user_id = ${userId}
    FOR SHARE`;
  const role = held[0]?.role;
  if (role !== 'OWNER' && role !== 'ADMIN')
    throw new McpConnectionError('organization_admin_required', 403);
}

async function isOrganizationAdmin(
  userId: number,
  organizationId: number,
): Promise<boolean> {
  const membership = await prisma.organizationUser.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true },
  });
  return membership?.role === 'OWNER' || membership?.role === 'ADMIN';
}

export async function completeCallback({
  user,
  code,
  state,
  iss,
  issuerKey,
}: {
  user: User;
  code: string;
  state: string;
  iss?: string;
  issuerKey?: string;
}): Promise<CompleteCallbackResult> {
  const pending = await prisma.mcpOAuthPendingFlow.findUnique({
    where: { state },
    include: { connection: { include: { clientRegistration: true } } },
  });
  if (!pending || pending.userId !== user.id)
    throw new McpConnectionError('invalid_state');
  const flow = pendingFlowContext(pending);
  const fail = (code: string): McpConnectionError =>
    new McpConnectionError(code, 400, flow);
  if (pending.expiresAt.getTime() <= Date.now() || pending.consumedAt)
    throw fail('invalid_state');
  const row = pending.connection;
  if (
    row.status !== 'PENDING' ||
    row.version !== pending.connectionVersion ||
    (row.ownerType === 'ORGANIZATION' &&
      !isOrganizationShareableMcpServer(row.serverKey)) ||
    !row.clientRegistration
  )
    throw fail('invalid_state');
  const clientIdMetadataDocument = isClientIdMetadataDocumentRegistration(
    row.clientRegistration,
  );
  const issRequired =
    pending.authorizationResponseIssParameterSupported ||
    clientIdMetadataDocument;
  if (
    (issRequired
      ? iss !== pending.authorizationServerIssuer
      : issuerKey !== issuerRedirectKey(pending.authorizationServerIssuer)) ||
    (iss !== undefined && iss !== pending.authorizationServerIssuer)
  ) {
    log.warn('MCP sign-in response failed its issuer binding', {
      classification: 'issuer_mismatch',
      issuer: diagnosticUrl(pending.authorizationServerIssuer),
      issRequired,
      issPresent: iss !== undefined,
      issuerKeyPresent: issuerKey !== undefined,
      clientIdMetadataDocument,
    });
    throw fail('issuer_mismatch');
  }
  await assertCuratedCloudUsable(row, fail);
  if (
    row.ownerOrganizationId !== null &&
    !(await isOrganizationAdmin(user.id, row.ownerOrganizationId))
  )
    throw fail('organization_admin_required');
  if (!(await mayUseClientSecret(row, row.clientRegistration)))
    throw fail('untrusted_authorization_server');
  const claim = await prisma.mcpOAuthPendingFlow.updateMany({
    where: { id: pending.id, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (claim.count !== 1) throw fail('invalid_state');
  try {
    const token = await exchangeAuthorizationCode({
      ...registrationConfig(row.clientRegistration),
      code,
      codeVerifier: decryptSecret(
        pending.codeVerifier,
        pending.tokenKeyVersion,
        buildMcpConnectionAad(pending),
      ),
      resource: pending.resourceUrl,
      fetch: oauthFetch,
    });
    const updated = await prisma.$transaction(async (tx) => {
      if (row.ownerOrganizationId !== null) {
        const held = await tx.$queryRaw<{ role: string }[]>`
          SELECT role FROM organization_users
          WHERE organization_id = ${row.ownerOrganizationId}
            AND user_id = ${user.id}
          FOR SHARE`;
        const role = held[0]?.role;
        if (role !== 'OWNER' && role !== 'ADMIN') return null;
      }
      return tx.mcpConnection.updateMany({
        where: {
          id: row.id,
          version: pending.connectionVersion,
          status: 'PENDING',
        },
        data: {
          ...encryptTokens(row, token.accessToken, token.refreshToken),
          status: 'CONNECTED',
          expiresAt: token.expiresAt ? new Date(token.expiresAt) : null,
          scope: token.scope ?? null,
          connectedAt: new Date(),
          lastError: null,
          version: { increment: 1 },
          ...(row.ownerOrganizationId === null
            ? {}
            : { connectedByUserId: user.id }),
        },
      });
    });
    if (updated === null) throw fail('organization_admin_required');
    if (!updated.count) throw fail('invalid_state');
    return flow;
  } catch (error) {
    const classification =
      error instanceof OAuthError
        ? error.code
        : error instanceof McpConnectionError &&
            error.code === 'organization_admin_required'
          ? error.code
          : 'callback_failed';
    if (error instanceof OAuthError)
      logOAuthFailure(
        'MCP token exchange failed',
        classification,
        error.attempt ? [error.attempt] : [],
      );
    if (classification === 'invalid_client')
      await evictRejectedRegistration(row.clientRegistration);
    await prisma.mcpConnection.updateMany({
      where: {
        id: row.id,
        version: pending.connectionVersion,
        status: 'PENDING',
      },
      data: {
        status: 'REAUTH_REQUIRED',
        lastError: classification,
        version: { increment: 1 },
      },
    });
    throw fail(classification);
  } finally {
    await prisma.mcpOAuthPendingFlow.deleteMany({ where: { id: pending.id } });
  }
}

function providerCallbackErrorCode(
  error: string,
): 'access_denied' | 'oauth_error' {
  return error === 'access_denied' ? 'access_denied' : 'oauth_error';
}

const STANDARD_AUTHORIZATION_ERRORS: ReadonlySet<string> = new Set([
  'invalid_request',
  'unauthorized_client',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'interaction_required',
  'login_required',
  'account_selection_required',
  'consent_required',
  'invalid_request_uri',
  'invalid_request_object',
  'request_not_supported',
  'request_uri_not_supported',
  'registration_not_supported',
]);

export async function retryWithoutAccountChooser({
  user,
  state,
  error,
}: {
  user: User;
  state: string;
  error: string;
}): Promise<string | null> {
  if (error === 'access_denied') return null;
  const pending = await prisma.mcpOAuthPendingFlow.findUnique({
    where: { state },
    include: { connection: true },
  });
  if (
    !pending ||
    pending.userId !== user.id ||
    pending.expiresAt.getTime() <= Date.now() ||
    pending.consumedAt ||
    !pending.authorizationUrl ||
    pending.connection.status !== 'PENDING' ||
    pending.connection.version !== pending.connectionVersion
  )
    return null;
  const nextState = createCodeVerifier();
  const authorizationUrl = withoutAccountChooser(
    pending.authorizationUrl,
    nextState,
  );
  if (!authorizationUrl) return null;
  const moved = await prisma.mcpOAuthPendingFlow.updateMany({
    where: {
      id: pending.id,
      state,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { state: nextState, authorizationUrl },
  });
  if (moved.count !== 1) return null;
  log.info('MCP sign-in retried without the account chooser', {
    issuer: diagnosticUrl(pending.authorizationServerIssuer),
    providerError: STANDARD_AUTHORIZATION_ERRORS.has(error) ? error : 'other',
  });
  return authorizationUrl;
}

export async function failCallback({
  user,
  state,
  error,
}: {
  user: User;
  state: string;
  error: string;
}): Promise<never> {
  const pending = await prisma.mcpOAuthPendingFlow.findUnique({
    where: { state },
    include: { connection: true },
  });
  if (!pending || pending.userId !== user.id)
    throw new McpConnectionError('invalid_state');
  const flow = pendingFlowContext(pending);
  const fail = (code: string): McpConnectionError =>
    new McpConnectionError(code, 400, flow);
  if (pending.expiresAt.getTime() <= Date.now() || pending.consumedAt)
    throw fail('invalid_state');
  const claim = await prisma.mcpOAuthPendingFlow.updateMany({
    where: { id: pending.id, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (claim.count !== 1) throw fail('invalid_state');
  const code = providerCallbackErrorCode(error);
  try {
    await prisma.mcpConnection.updateMany({
      where: {
        id: pending.connection.id,
        version: pending.connectionVersion,
        status: 'PENDING',
      },
      data: { lastError: code },
    });
  } finally {
    await prisma.mcpOAuthPendingFlow.deleteMany({ where: { id: pending.id } });
  }
  throw fail(code);
}

class FlowNotClaimed extends Error {}

export interface RefusedPendingFlow {
  readonly serverKey: string;
  readonly attemptId?: string;
}

export async function refusePendingFlow({
  state,
  code,
}: {
  state: string;
  code: string;
}): Promise<RefusedPendingFlow | null> {
  const pending = await prisma.mcpOAuthPendingFlow.findUnique({
    where: { state },
    include: { connection: true },
  });
  if (
    !pending ||
    pending.consumedAt ||
    pending.expiresAt.getTime() <= Date.now()
  )
    return null;
  let ended = true;
  try {
    await prisma.$transaction(async (tx): Promise<void> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${connectionRowLockKey(pending.connection)}, 0))`;
      await tx.mcpConnection.updateMany({
        where: {
          id: pending.connectionId,
          version: pending.connectionVersion,
          status: 'PENDING',
        },
        data: { lastError: code },
      });
      const claim = await tx.mcpOAuthPendingFlow.deleteMany({
        where: {
          id: pending.id,
          state,
          consumedAt: null,
          expiresAt: { gt: new Date() },
        },
      });
      if (claim.count !== 1) throw new FlowNotClaimed();
    });
  } catch (error) {
    if (!(error instanceof FlowNotClaimed)) throw error;
    ended = false;
  }
  if (!ended) return null;
  const { serverKey, attemptId } = pendingFlowContext(pending);
  return { serverKey, ...(attemptId === undefined ? {} : { attemptId }) };
}

export async function pendingAuthorizationUrl({
  user,
  state,
}: {
  user: User;
  state: string;
}): Promise<string> {
  const pending = await prisma.mcpOAuthPendingFlow.findUnique({
    where: { state },
    include: { connection: true },
  });
  if (!pending) throw new McpConnectionError('invalid_state');
  if (pending.userId !== user.id)
    throw new McpConnectionError('account_mismatch', 403);
  if (
    pending.expiresAt.getTime() <= Date.now() ||
    pending.consumedAt ||
    !pending.authorizationUrl ||
    pending.connection.status !== 'PENDING' ||
    pending.connection.version !== pending.connectionVersion
  )
    throw new McpConnectionError(
      'invalid_state',
      400,
      pendingFlowContext(pending),
    );
  return pending.authorizationUrl;
}

export async function listConnections(
  user: User,
  projectAuthorizationExpiry = false,
): Promise<PublicConnection[]> {
  const query = {
    where: { userId: user.id },
    select: { ...publicConnectionSelect, createdAt: true },
    orderBy: { createdAt: 'desc' },
  } satisfies Prisma.McpConnectionFindManyArgs;
  const rows = projectAuthorizationExpiry
    ? await prisma.$transaction(
        async (tx) => {
          const now = new Date();
          const scoped = await tx.mcpConnection.findMany({
            ...query,
            select: {
              ...query.select,
              version: true,
              pendingFlows: {
                select: {
                  connectionVersion: true,
                  expiresAt: true,
                  consumedAt: true,
                },
              },
            },
          });
          return scoped.map(({ pendingFlows, version, ...row }) => {
            const expired =
              row.status === 'PENDING' &&
              row.authMode === 'OAUTH' &&
              !row.lastError &&
              !pendingFlows.some(
                (flow) =>
                  flow.connectionVersion === version &&
                  (flow.consumedAt !== null || flow.expiresAt > now),
              );
            return expired ? { ...row, lastError: 'invalid_state' } : row;
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      )
    : await prisma.mcpConnection.findMany(query);
  const defaults = effectiveDefaultIds(
    rows.map((row) => ({ ...row, id: row.externalId })),
  );
  return rows.map((row) => {
    const { createdAt, ...stored } = row;
    void createdAt;
    return {
      ...publicConnection(stored),
      isDefault: defaults.has(row.externalId),
    };
  });
}

async function withEffectiveDefaults(
  userId: number,
  rows: readonly PublicConnection[],
): Promise<PublicConnection[]> {
  if (rows.length === 0) return [];
  const siblings = await prisma.mcpConnection.findMany({
    where: {
      userId,
      serverKey: { in: [...new Set(rows.map((row) => row.serverKey))] },
    },
    select: {
      externalId: true,
      kind: true,
      serverKey: true,
      configId: true,
      isDefault: true,
      createdAt: true,
    },
  });
  const defaults = effectiveDefaultIds(
    siblings.map(({ externalId, ...row }) => ({ ...row, id: externalId })),
  );
  return rows.map((row) => ({ ...row, isDefault: defaults.has(row.id) }));
}
export type McpConnectionStatusRow = Pick<
  PublicConnection,
  | 'id'
  | 'kind'
  | 'serverKey'
  | 'configId'
  | 'status'
  | 'enabled'
  | 'isDefault'
  | 'displayName'
  | 'label'
> & {
  readonly brandExternalId: string | null;
};

export async function listConnectionStatuses(
  userId: number,
): Promise<McpConnectionStatusRow[]> {
  const rows = await prisma.mcpConnection.findMany({
    where: { userId },
    select: {
      externalId: true,
      kind: true,
      serverKey: true,
      configId: true,
      status: true,
      enabled: true,
      isDefault: true,
      createdAt: true,
      displayName: true,
      label: true,
      brand: { select: { key: true } },
    },
  });
  const defaults = effectiveDefaultIds(
    rows.map((row) => ({ ...row, id: row.externalId })),
  );
  return rows.map((row) => ({
    id: row.externalId,
    kind: row.kind,
    serverKey: row.serverKey,
    configId: row.configId,
    status: row.status,
    enabled: row.enabled,
    isDefault: defaults.has(row.externalId),
    displayName: row.displayName,
    label: row.label,
    brandExternalId: row.brand?.key ?? null,
  }));
}

export async function getConnection(
  user: User,
  id: string,
): Promise<PublicConnection> {
  const row = await prisma.mcpConnection.findFirst({
    where: { userId: user.id, externalId: id },
    select: publicConnectionSelect,
  });
  if (!row) throw new McpConnectionError('not_found', 404);
  const [connection] = await withEffectiveDefaults(user.id, [
    publicConnection(row),
  ]);
  if (!connection) throw new McpConnectionError('not_found', 404);
  return connection;
}
export async function disconnect(user: User, id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const row = await tx.mcpConnection.findFirst({
      where: { userId: user.id, externalId: id },
    });
    if (!row) throw new McpConnectionError('not_found', 404);
    await disconnectConnectionRow(tx, row);
  });
}

export async function disconnectConnectionRow(
  tx: Prisma.TransactionClient,
  row: Pick<McpConnection, 'id' | 'clientRegistrationId'>,
): Promise<void> {
  await tx.mcpConnection.update({
    where: { id: row.id },
    data: {
      status: 'DISCONNECTED',
      accessTokenEnc: null,
      refreshTokenEnc: null,
      bearerTokenEnc: null,
      tokenKeyVersion: null,
      expiresAt: null,
      scope: null,
      lastError: null,
      refreshRetryAt: null,
      clientRegistrationId: null,
      version: { increment: 1 },
    },
  });
  await tx.mcpOAuthPendingFlow.deleteMany({
    where: { connectionId: row.id },
  });
  if (row.clientRegistrationId)
    await deleteUnreferencedPrivateRegistration(tx, row.clientRegistrationId);
}

export async function removeConnection(
  user: User,
  id: string,
  options: { unlessConnected?: boolean } = {},
): Promise<void> {
  try {
    await prisma.$transaction(async (tx): Promise<void> => {
      const row = await tx.mcpConnection.findFirst({
        where: { userId: user.id, externalId: id },
      });
      if (!row) throw new McpConnectionError('not_found', 404);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${connectionLockKey({ userId: user.id, serverKey: row.serverKey, configId: row.configId })}, 0))`;
      await tx.mcpOAuthPendingFlow.deleteMany({
        where: { connectionId: row.id },
      });
      const removed = options.unlessConnected
        ? await removeUnconnected(tx, row.id)
        : await tx.mcpConnection.delete({ where: { id: row.id } });
      if (removed.clientRegistrationId)
        await deleteUnreferencedPrivateRegistration(
          tx,
          removed.clientRegistrationId,
        );
      const namesOnlyThisAccount =
        removed.kind === 'CUSTOM' ||
        isAccountMcpInstanceConfigId(removed.configId);
      await removeMcpServerRefFromCloudSelections(
        tx,
        user.id,
        { serverId: removed.serverKey, configId: removed.configId },
        namesOnlyThisAccount ? undefined : removed.externalId,
      );
    }, CLOUD_SELECTIONS_TRANSACTION_OPTIONS);
  } catch (error) {
    if (error instanceof CloudWorkspaceDefaultsConflictError)
      throw new McpConnectionError('connection_busy', 409);
    throw error;
  }
}

async function removeUnconnected(
  tx: Pick<typeof prisma, 'mcpConnection'>,
  id: number,
): Promise<McpConnection> {
  const current = await tx.mcpConnection.findUnique({ where: { id } });
  const deleted = await tx.mcpConnection.deleteMany({
    where: { id, status: { not: 'CONNECTED' } },
  });
  if (!current || deleted.count !== 1)
    throw new McpConnectionError('connection_connected', 409);
  return current;
}

export async function deleteUnreferencedPrivateRegistration(
  db: Pick<typeof prisma, 'mcpOAuthClientRegistration'>,
  registrationId: number,
): Promise<void> {
  await db.mcpOAuthClientRegistration.deleteMany({
    where: {
      id: registrationId,
      redirectOrigin: null,
      platformClientId: null,
      connections: { none: {} },
    },
  });
}
export async function setEnabledTools(
  user: User,
  id: string,
  tools: string[] | null,
): Promise<PublicConnection> {
  const updated = await prisma.mcpConnection.updateMany({
    where: { userId: user.id, externalId: id },
    data: { enabledTools: tools === null ? Prisma.DbNull : tools },
  });
  if (!updated.count) throw new McpConnectionError('not_found', 404);
  return getConnection(user, id);
}

export async function updateConnection(
  user: User,
  id: string,
  input: UpdateAccountMcpConnectionRequest,
): Promise<PublicConnection> {
  const row = await prisma.mcpConnection.findFirst({
    where: { userId: user.id, externalId: id },
  });
  if (!row) throw new McpConnectionError('not_found', 404);
  const editsGrant =
    input.displayName !== undefined ||
    input.customUrl !== undefined ||
    input.headers !== undefined ||
    input.bearerToken !== undefined;
  const editsAccount =
    input.label !== undefined || input.isDefault !== undefined;
  if (!editsGrant && !editsAccount && input.enabled === undefined)
    throw new McpConnectionError('invalid_request');
  if (input.isDefault !== undefined && input.isDefault !== true)
    throw new McpConnectionError('invalid_request');
  if (editsAccount && row.kind === 'DESKTOP')
    throw new McpConnectionError('invalid_request');
  const label = typeof input.label === 'string' ? input.label.trim() : null;
  if (
    input.label !== undefined &&
    label !== null &&
    (label === '' || label.length > ACCOUNT_MCP_LABEL_MAX_LENGTH)
  )
    throw new McpConnectionError('invalid_request');
  if (editsGrant) await assertCuratedCloudUsable(row);
  const custom = row.kind === 'CUSTOM';
  if (
    !custom &&
    (input.displayName !== undefined || input.customUrl !== undefined)
  )
    throw new McpConnectionError('invalid_request');
  let headers: ExtraHeaders | undefined;
  if (input.headers !== undefined) {
    const parsed = custom ? parseExtraHeaders(input.headers) : null;
    if (!parsed)
      throw new McpInvalidHeadersError(
        custom ? refusedExtraHeaderName(input.headers) : undefined,
      );
    headers = parsed;
  }
  const displayName = input.displayName?.trim();
  if (
    displayName !== undefined &&
    (displayName === '' || displayName.length > MAX_DISPLAY_NAME_LENGTH)
  )
    throw new McpConnectionError('invalid_request');
  const token = input.bearerToken;
  if (typeof token === 'string' && !isValidBearerToken(token))
    throw new McpConnectionError('invalid_token');
  let requestedUrl: string | undefined;
  if (input.customUrl !== undefined) {
    try {
      requestedUrl = buildCanonicalResourceUrl(
        validateUpstreamUrl(input.customUrl).toString(),
      );
    } catch {
      throw new McpConnectionError('invalid_url');
    }
  }
  const scope: ConnectionScope = {
    userId: user.id,
    serverKey: row.serverKey,
    configId: row.configId,
  };
  await prisma.$transaction(async (tx): Promise<void> => {
    if (input.isDefault)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${defaultLockKey(scope)}, 0))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${connectionLockKey(scope)}, 0))`;
    const current = await tx.mcpConnection.findFirst({
      where: { id: row.id, userId: user.id },
    });
    if (!current) throw new McpConnectionError('not_found', 404);
    if (input.isDefault)
      await tx.mcpConnection.updateMany({
        where: {
          userId: current.userId,
          serverKey: current.serverKey,
          isDefault: true,
          id: { not: current.id },
        },
        data: { isDefault: false },
      });
    const movedUrl =
      requestedUrl !== undefined && requestedUrl !== current.upstreamUrl
        ? requestedUrl
        : null;
    const grantReset = movedUrl !== null || token !== undefined;
    const nextHeaders =
      headers ??
      (movedUrl !== null && !isSameOrigin(movedUrl, current.upstreamUrl)
        ? {}
        : undefined);
    const disconnected = current.status === 'DISCONNECTED';
    if (typeof token === 'string' && custom && disconnected) {
      await tx.$executeRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      await assertCustomConnectionCapacity(tx, user.id, current.id);
    }
    const bearer =
      typeof token === 'string'
        ? encryptSecret(token, buildMcpConnectionAad(scope))
        : null;
    await tx.mcpConnection.update({
      where: { id: current.id },
      data: {
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.label === undefined ? {} : { label }),
        ...(input.isDefault ? { isDefault: true } : {}),
        ...(displayName === undefined ? {} : { displayName }),
        ...(nextHeaders === undefined
          ? {}
          : encryptExtraHeaders(
              personalMcpConnectionAadScope(scope),
              nextHeaders,
            )),
        ...(movedUrl === null
          ? {}
          : { upstreamUrl: movedUrl, resourceUrl: movedUrl }),
        ...(grantReset
          ? {
              accessTokenEnc: null,
              refreshTokenEnc: null,
              bearerTokenEnc: bearer?.envelope ?? null,
              tokenKeyVersion: bearer?.keyVersion ?? null,
              expiresAt: null,
              scope: null,
              refreshRetryAt: null,
              authServerIssuer: null,
              clientRegistrationId: null,
              lastError: null,
              authMode: bearer
                ? ('BEARER' as const)
                : token === null
                  ? ('NONE' as const)
                  : current.authMode,
              status: bearer
                ? ('CONNECTED' as const)
                : disconnected
                  ? ('DISCONNECTED' as const)
                  : ('REAUTH_REQUIRED' as const),
              connectedAt: bearer ? new Date() : null,
              version: { increment: 1 },
            }
          : {}),
      },
    });
    if (!grantReset) return;
    await tx.mcpOAuthPendingFlow.deleteMany({
      where: { connectionId: current.id },
    });
    if (current.clientRegistrationId)
      await deleteUnreferencedPrivateRegistration(
        tx,
        current.clientRegistrationId,
      );
  });
  return getConnection(user, id);
}

export type ProxyConnection = Pick<
  McpConnection,
  | 'id'
  | 'externalId'
  | 'ownerType'
  | 'userId'
  | 'ownerOrganizationId'
  | 'label'
  | 'kind'
  | 'serverKey'
  | 'configId'
  | 'displayName'
  | 'upstreamUrl'
  | 'authMode'
  | 'status'
  | 'enabledTools'
  | 'readOnlyTools'
  | 'version'
  | 'extraHeadersEnc'
  | 'extraHeadersKeyVersion'
  | 'hostApiKeyId'
> & {
  readonly brand: { readonly key: string } | null;
};

const PROXY_CONNECTION_SELECT = {
  id: true,
  externalId: true,
  ownerType: true,
  userId: true,
  ownerOrganizationId: true,
  label: true,
  kind: true,
  serverKey: true,
  configId: true,
  displayName: true,
  upstreamUrl: true,
  authMode: true,
  status: true,
  enabledTools: true,
  readOnlyTools: true,
  version: true,
  extraHeadersEnc: true,
  extraHeadersKeyVersion: true,
  hostApiKeyId: true,
  brand: { select: { key: true } },
} as const;

async function cloudUsableProxyConnection(
  row: ProxyConnection | null,
  catalogBrands: readonly string[],
): Promise<ProxyConnection | null> {
  if (!row || row.kind !== 'CURATED') return row;
  if (!row.brand) return null;
  for (const brand of new Set([...catalogBrands, row.brand.key]))
    if (
      (await missingCloudUsableCuratedMcpKeys(brand, [row.serverKey])).has(
        row.serverKey,
      )
    )
      return null;
  return row;
}

export type ProxyConnectionRefusal = 'not_found' | 'catalog_brand_unresolved';

export type ProxyConnectionLookup =
  | { readonly ok: true; readonly connection: ProxyConnection }
  | { readonly ok: false; readonly reason: ProxyConnectionRefusal };

export async function getProxyConnection(
  user: User,
  routeId: string,
  catalogBrand: string | null,
): Promise<ProxyConnectionLookup> {
  const row = await prisma.mcpConnection.findFirst({
    where: {
      routeId,
      userId: user.id,
      enabled: true,
      status: { in: ['CONNECTED', 'REAUTH_REQUIRED'] },
    },
    select: PROXY_CONNECTION_SELECT,
  });
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.kind !== 'CURATED') return { ok: true, connection: row };
  if (catalogBrand === null)
    return { ok: false, reason: 'catalog_brand_unresolved' };
  return (await cloudUsableProxyConnection(row, [catalogBrand]))
    ? { ok: true, connection: row }
    : { ok: false, reason: 'not_found' };
}

export async function getOrganizationProxyConnection(
  routeId: string,
  catalogBrand: string | null,
): Promise<ProxyConnectionLookup> {
  const row = await prisma.mcpConnection.findFirst({
    where: {
      routeId,
      ownerType: 'ORGANIZATION',
      enabled: true,
      status: { in: ['CONNECTED', 'REAUTH_REQUIRED'] },
      kind: { not: 'DESKTOP' },
    },
    select: PROXY_CONNECTION_SELECT,
  });
  if (
    !row ||
    row.ownerOrganizationId === null ||
    !isOrganizationShareableMcpServer(row.serverKey)
  )
    return { ok: false, reason: 'not_found' };
  if (row.kind !== 'CURATED') return { ok: true, connection: row };
  if (catalogBrand === null)
    return { ok: false, reason: 'catalog_brand_unresolved' };
  return (await cloudUsableProxyConnection(row, [catalogBrand]))
    ? { ok: true, connection: row }
    : { ok: false, reason: 'not_found' };
}

export async function getOrganizationProxyConnectionById(
  organizationId: number,
  id: string,
): Promise<ProxyConnection | null> {
  const row = await prisma.mcpConnection.findFirst({
    where: {
      externalId: id,
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: organizationId,
      status: { in: ['CONNECTED', 'REAUTH_REQUIRED'] },
      kind: { not: 'DESKTOP' },
    },
    select: PROXY_CONNECTION_SELECT,
  });
  if (!row || !isOrganizationShareableMcpServer(row.serverKey)) return null;
  return cloudUsableProxyConnection(row, []);
}

export async function getProxyConnectionById(
  user: User,
  id: string,
): Promise<ProxyConnection | null> {
  return cloudUsableProxyConnection(
    await prisma.mcpConnection.findFirst({
      where: {
        externalId: id,
        userId: user.id,
        status: { in: ['CONNECTED', 'REAUTH_REQUIRED'] },
      },
      select: PROXY_CONNECTION_SELECT,
    }),
    [],
  );
}
