import type {
  McpRemovalCandidatesResult,
  InspectMcpRemovalRequest,
  InspectMcpRemovalResult,
  ForceMcpRemovalRequest,
  ForceMcpRemovalWindowResult,
} from '@canopy/protocol/mcp-removal';
import type {
  CoreIntegrationMcpOAuthClaudeCodeSignInRunParams as ClaudeCodeMcpSignInRequest,
  CoreIntegrationMcpOAuthClaudeCodeSignInRunResult as ClaudeCodeMcpSignInResult,
} from '@canopy/protocol/canopy-core';
import type {
  AccountMcpClientSetup,
  AccountMcpOAuthClientCredentials,
} from '@canopy/protocol/mcp-servers';

import type {
  AccountMcpConnection,
  AccountMcpUpstreamTool,
  DetectedMcpServerInfo,
  InstallMcpServerForHarnessesRequest,
  McpHttpAuthHandler,
  McpServerHarnessInstalls,
  RetryMcpServerHarnessInstallRequest,
  McpOAuthConfigData,
  McpServerConfigData,
  McpServerConfigSummary,
  McpServerData,
  McpServerDefinitionData,
  McpServerHealthCheckResult,
  McpServerIndexEntry,
  McpServerRef,
  McpServerStatusEntry,
  McpServerTestConnectionResult,
  ProviderConnectorListResult,
  ProviderConnectorProvider,
  UpdateAccountMcpConnectionRequest as ProtocolUpdateAccountMcpConnectionRequest,
} from '@canopy/protocol/mcp-servers';
import type { CuratedMcpServerListResponse } from '@canopy/protocol/mcp-catalog';
import type { SecretValueInput } from './stored-secrets';
import type { ChatTabPluginSelections } from '../execution-types';

export type { ClaudeCodeMcpSignInRequest, ClaudeCodeMcpSignInResult };
export type {
  AccountMcpConnection,
  AccountMcpUpstreamTool,
  DetectedMcpServerInfo,
  McpHttpAuthHandler,
  McpHttpAuthPreference,
  McpHttpAuthTarget,
  McpOAuthConfigData,
  McpPluginHttpAuthTarget,
  McpServerAuthStatus,
  McpServerConfigData,
  McpServerConfigSummary,
  McpServerConnectionStatus,
  McpServerCuratedMetadata,
  McpServerData,
  McpServerDefinitionData,
  McpServerHealthCheckResult,
  McpServerIndexEntry,
  McpServerStatusEntry,
  McpServerRef,
  McpServerTestConnectionResult,
  McpServerType,
  McpStandaloneHttpAuthTarget,
  ProviderAlternateRoute,
  ProviderConnectorEntry,
  ProviderConnectorListResult,
  ProviderConnectorProvider,
  ProviderConnectorRow,
  ProviderConnectorUnavailableReason,
} from '@canopy/protocol/mcp-servers';

export interface McpServersIndexFile {
  version: 1;
  servers: McpServerIndexEntry[];
  accountConnectionsAvailable?: boolean;
  accountConnectionsUnavailableReason?: 'sign-in-required' | 'unavailable';
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isUnknownRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function isMcpServerConfigSummary(
  value: unknown,
): value is McpServerConfigSummary {
  return (
    isUnknownRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.enabled === 'boolean'
  );
}

function isMcpServerIndexEntry(value: unknown): value is McpServerIndexEntry {
  return (
    isUnknownRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    (value.type === 'command' || value.type === 'http') &&
    Array.isArray(value.configs) &&
    value.configs.every(isMcpServerConfigSummary) &&
    (value.logoUrl === undefined || typeof value.logoUrl === 'string') &&
    (value.curatedKey === undefined || typeof value.curatedKey === 'string') &&
    typeof value.updatedAt === 'string'
  );
}

export function isMcpServersIndexFile(
  value: unknown,
): value is McpServersIndexFile {
  return (
    isUnknownRecord(value) &&
    value.version === 1 &&
    Array.isArray(value.servers) &&
    value.servers.every(isMcpServerIndexEntry)
  );
}

export interface McpServerFile {
  version: 1;
  server: McpServerData;
}

export type McpServerDataView = McpServerData<SecretValueInput>;
export type McpServerDefinitionView = McpServerDefinitionData<SecretValueInput>;
export type McpServerConfigView = McpServerConfigData<SecretValueInput>;
export type McpOAuthConfigView = McpOAuthConfigData<SecretValueInput>;
export interface McpServerFileView {
  version: 1;
  server: McpServerDataView;
}

export function normalizeHttpAuthHandler(
  value: unknown,
): McpHttpAuthHandler | undefined {
  if (value === undefined) return undefined;
  if (value === 'canopy' || value === 'provider' || value === 'account')
    return value;
  throw new Error(
    'HTTP auth handler must be "canopy", "provider", or "account".',
  );
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalStringArray(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
  );
}

function isMcpOAuthConfigData(value: unknown): value is McpOAuthConfigData {
  return (
    isUnknownRecord(value) &&
    isOptionalString(value.clientId) &&
    isOptionalString(value.clientSecret) &&
    (value.callbackPort === undefined ||
      (typeof value.callbackPort === 'number' &&
        Number.isInteger(value.callbackPort))) &&
    (value.vendorRegisteredRedirect === undefined ||
      typeof value.vendorRegisteredRedirect === 'boolean') &&
    isOptionalString(value.authorizationUrl) &&
    isOptionalString(value.tokenUrl) &&
    isOptionalStringArray(value.scopes) &&
    isOptionalString(value.audience) &&
    isOptionalBoolean(value.usePkce)
  );
}

type PersistedMcpServerDefinitionData = Omit<
  McpServerDefinitionData,
  'curated' | 'httpAuthHandler'
> & {
  curated?: unknown;
  httpAuthHandler?: unknown;
};

type PersistedMcpServerFile = Omit<McpServerFile, 'server'> & {
  server: Omit<McpServerData, 'definition'> & {
    definition: PersistedMcpServerDefinitionData;
  };
};

function isPersistedMcpServerDefinitionData(
  value: unknown,
): value is PersistedMcpServerDefinitionData {
  return (
    isUnknownRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    (value.type === 'command' || value.type === 'http') &&
    isOptionalString(value.command) &&
    isOptionalStringArray(value.args) &&
    isOptionalString(value.url) &&
    (value.headers === undefined || isStringRecord(value.headers)) &&
    (value.oauth === undefined || isMcpOAuthConfigData(value.oauth)) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

function isMcpServerConfigData(value: unknown): value is McpServerConfigData {
  return (
    isUnknownRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.enabled === 'boolean' &&
    isStringRecord(value.envVars) &&
    Array.isArray(value.extraArgs) &&
    value.extraArgs.every((entry) => typeof entry === 'string') &&
    isStringRecord(value.extraHeaders) &&
    isOptionalString(value.authToken) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

function isPersistedMcpServerFile(
  value: unknown,
): value is PersistedMcpServerFile {
  return (
    isUnknownRecord(value) &&
    value.version === 1 &&
    isUnknownRecord(value.server) &&
    isPersistedMcpServerDefinitionData(value.server.definition) &&
    Array.isArray(value.server.configs) &&
    value.server.configs.every(isMcpServerConfigData)
  );
}

export function normalizeCuratedMetadata(
  definition: Pick<McpServerDefinitionData, 'type'> & { curated?: unknown },
): McpServerDefinitionData['curated'] {
  if (definition.curated === undefined) return undefined;
  if (definition.type !== 'http') {
    throw new Error('Curated metadata is only supported for HTTP MCP servers.');
  }
  const raw: unknown = definition.curated;
  if (!isUnknownRecord(raw)) {
    throw new Error('Curated MCP server metadata must be an object.');
  }
  if (typeof raw.key !== 'string' || raw.key.trim().length === 0) {
    throw new Error('Curated MCP server key is required.');
  }
  const optional = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      throw new Error(`Curated MCP server ${key} must be a string.`);
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const logoUrl = optional('logoUrl');
  const docsUrl = optional('docsUrl');
  const supportUrl = optional('supportUrl');
  const privacyPolicyUrl = optional('privacyPolicyUrl');
  const authorName = optional('authorName');
  const authorUrl = optional('authorUrl');
  if (
    raw.requiresProviderAuth !== undefined &&
    typeof raw.requiresProviderAuth !== 'boolean'
  ) {
    throw new Error(
      'Curated MCP server requiresProviderAuth must be a boolean.',
    );
  }
  return {
    key: raw.key.trim(),
    ...(logoUrl ? { logoUrl } : {}),
    ...(docsUrl ? { docsUrl } : {}),
    ...(supportUrl ? { supportUrl } : {}),
    ...(privacyPolicyUrl ? { privacyPolicyUrl } : {}),
    ...(authorName ? { authorName } : {}),
    ...(authorUrl ? { authorUrl } : {}),
    ...(typeof raw.requiresProviderAuth === 'boolean'
      ? { requiresProviderAuth: raw.requiresProviderAuth }
      : {}),
  };
}

export function normalizeMcpServerFile(
  value: unknown,
  id = 'unknown',
): McpServerFile {
  if (!isPersistedMcpServerFile(value)) {
    throw new Error(`Invalid MCP server file for ${id}`);
  }
  const definition = value.server.definition;
  const curated = normalizeCuratedMetadata(definition);
  const httpAuthHandler = normalizeHttpAuthHandler(definition.httpAuthHandler);
  if (definition.type !== 'http' && httpAuthHandler !== undefined) {
    throw new Error('HTTP auth handler is only supported for HTTP servers.');
  }
  const normalizedDefinition: McpServerDefinitionData = {
    ...definition,
    curated,
    httpAuthHandler,
  };
  return {
    version: 1,
    server: { ...value.server, definition: normalizedDefinition },
  };
}

export interface McpServerToolsCacheEntry {
  tools: string[];
  discoveredAt: string;
  sourceFingerprint?: string;
}

export interface McpServerToolsCacheFile {
  version: 1;
  entries: Record<string, McpServerToolsCacheEntry>;
}

export interface ListDetectedMcpServersRequest {
  selections: ChatTabPluginSelections;
}

export interface ListDetectedMcpServersResponse {
  servers: DetectedMcpServerInfo[];
  discoveryIncomplete?: true;
  warnings: string[];
}

export interface StartMcpOAuthPluginTarget {
  marketplaceId: string;
  pluginName: string;
  serverName: string;
  provider?: 'claude' | 'codex';
}

export interface StartMcpOAuthLoginRequest {
  serverId?: string;
  configId?: string;
  plugin?: StartMcpOAuthPluginTarget;
  attemptId?: string;
  startDeadlineMs?: number;
  configurationRevision?: string;
  expectedAccountId?: string | null;
  rejectedOAuthTokenRevision?: string;
  force?: boolean;
  browser?: 'external' | 'embedded';
  mcpSignInStartId?: string;
}

export interface StartMcpOAuthLoginResponse {
  status: 'started' | 'completed';
  completion?: 'already_authorized' | 'no_auth_required';
  authorizationUrl?: string;
  flowId?: string;
}

export interface McpOAuthAttemptKey {
  attemptId: string;
}

export type McpOAuthAttemptStatus =
  | 'pending'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'unknown';

export type StartDeviceMcpOAuthResult =
  | StartMcpOAuthLoginResponse
  | { status: 'failed' | 'cancelled' | 'unavailable' };

export interface VerifyMcpOAuthConnectionRequest {
  verificationId: string;
  serverId: string;
  configId: string;
  expectedAccountId: string | null;
  deadlineMs: number;
  configurationRevision?: string;
}

export type VerifyMcpOAuthConnectionResult =
  | {
      status: 'ready';
      configurationRevision: string;
      tools: string[];
      usedAuthorization: boolean;
      expiresAtMs?: number;
    }
  | {
      status: 'needs_auth';
      configurationRevision: string;
      rejectedOAuthTokenRevision?: string;
    }
  | { status: 'failed' | 'unavailable' };

export interface ClearMcpOAuthTokenRequest {
  serverId: string;
  configId: string;
}

export type McpProxyStatus = 'stopped' | 'running' | 'error';

export interface McpProxyState {
  port: number;
  status: McpProxyStatus;
  portLocked?: boolean;
  refreshedAt?: string;
  error?: string;
}

export type AccountMcpConnectionSummary = Omit<
  AccountMcpConnection,
  'routeId' | 'enabledTools'
>;

export interface SaveMcpServerRequest extends McpServerDataView {
  accountConnectionId?: string;
  accountRouting?: 'clear';
}

export interface DesktopMcpSaveOptions {
  harnessInstallAccountId: string | null;
}

export interface SaveMcpServerResult extends McpServerFileView {
  harnessInstallReceipt?: string;
}

export interface DesktopMcpHarnessInstallRequest extends InstallMcpServerForHarnessesRequest {
  harnessInstallReceipt?: string;
}

export type StartAccountMcpConnectionRequest = (
  | {
      serverKey: string;
      endpointUrl?: string;
      customUrl?: never;
      displayName?: never;
      headers?: never;
    }
  | {
      customUrl: string;
      displayName?: string;
      headers?: Record<string, SecretValueInput>;
      serverKey?: never;
      endpointUrl?: never;
    }
) & {
  configId: string;
  label?: string;
  bearerToken?: SecretValueInput;
  secretSource?: AccountMcpSecretSource;
  oauthClient?: AccountMcpOAuthClientCredentials;
  expectedAccountId?: string;
  browser?: 'embedded';
};
export type StartAccountMcpConnectionResponse =
  | { connection: AccountMcpConnection }
  | {
      authorizationUrl: string;
      embeddedUrl?: string;
    };

export interface AccountMcpSecretSource {
  serverId: string;
}

export type UpdateAccountMcpConnectionRequest = Omit<
  ProtocolUpdateAccountMcpConnectionRequest,
  'headers' | 'bearerToken'
> & {
  headers?: Record<string, SecretValueInput>;
  bearerToken?: SecretValueInput | null;
  expectedAccountId?: string;
  secretSource?: AccountMcpSecretSource;
};

export interface RemoveAccountMcpConnectionResponse {
  removed: boolean;
}

export interface RewriteMcpServerRefsRequest {
  from: Array<{ serverId: string; configId?: string }>;
  to: McpServerRef;
  retire?: { serverId: string; fingerprint: string };
}

export interface RewriteMcpServerRefsResponse {
  globalDefaults: boolean;
  workspaces: number;
  chats: number;
  retired?: 'removed' | 'changed';
}

export type AccountMcpConnectionErrorCode =
  | 'connection-timeout'
  | 'account-changed'
  | 'oauth-client-required'
  | 'connection-limit-reached'
  | 'invalid-headers'
  | 'invalid-url'
  | 'edit-unavailable'
  | 'connect-refused';

export interface AccountMcpConnectionErrorDetails {
  clientSetup?: AccountMcpClientSetup;
  serverCode?: string;
  desktopSignIn?: boolean;
}

const ACCOUNT_MCP_CONNECTION_ERROR_MESSAGES: Record<
  AccountMcpConnectionErrorCode,
  string
> = {
  'connection-timeout': 'Connection timed out. Connect again.',
  'account-changed': 'Account changed. Connect again.',
  'oauth-client-required':
    'This server needs its OAuth client ID. Connect again.',
  'connection-limit-reached':
    'Your cloud account has reached its server limit. Disconnect one to add another.',
  'invalid-headers':
    "Your cloud account couldn't store this server's headers. Check them and try again.",
  'invalid-url':
    "Your cloud account can't reach this URL. Use a public HTTPS address.",
  'edit-unavailable':
    "Your cloud account can't edit servers yet. Try again after it updates.",
  'connect-refused': 'Could not connect. Try again.',
};

export class AccountMcpConnectionError extends Error {
  constructor(
    readonly code: AccountMcpConnectionErrorCode,
    readonly header?: string,
    readonly details: AccountMcpConnectionErrorDetails = {},
  ) {
    super(
      code === 'invalid-headers' && header
        ? `Your cloud account couldn't store the ${header} header. Check it and try again.`
        : ACCOUNT_MCP_CONNECTION_ERROR_MESSAGES[code],
    );
    this.name = 'AccountMcpConnectionError';
  }
}

export interface AccountMcpConnectionFailure {
  error: {
    code: AccountMcpConnectionErrorCode;
    header?: string;
  } & AccountMcpConnectionErrorDetails;
}

export interface McpScopeProjectsRequest {
  readonly serverKey: string;
  readonly scopeKey: string;
  readonly projectIds: readonly string[];
  readonly fresh?: boolean;
  readonly releaseHold?: string;
}

export interface McpScopeProjectsRead {
  readonly accountId: string;
  readonly claim: {
    readonly claimId: string;
    readonly scopeKey: string;
    readonly serverKey: string;
    readonly connectionId: string;
    readonly configId: string;
    readonly usable: boolean;
  } | null;
  readonly liveConnectionIds: readonly string[];
  readonly projects: readonly {
    readonly projectId: string;
    readonly storedFill: unknown;
    readonly sharedChat: boolean;
    readonly otherChoice: boolean;
  }[];
}

export interface McpScopeClaimProjectsExclusion {
  readonly accountId: string;
  readonly scopeKey: string;
  readonly serverKey: string;
  readonly claimId: string;
  readonly expectedClaimId: string | null;
  readonly projects: readonly {
    readonly projectId: string;
    readonly storedFill: unknown;
  }[];
}

export interface McpServersAPI {
  removalCandidates(): Promise<McpRemovalCandidatesResult>;
  inspectRemoval(
    request: InspectMcpRemovalRequest,
  ): Promise<InspectMcpRemovalResult>;
  forceRemoval(
    request: ForceMcpRemovalRequest,
  ): Promise<ForceMcpRemovalWindowResult>;
  startAccountConnection(
    request: StartAccountMcpConnectionRequest,
  ): Promise<StartAccountMcpConnectionResponse | AccountMcpConnectionFailure>;
  getAccountConnection(id: string): Promise<AccountMcpConnection>;
  updateAccountConnection(
    id: string,
    request: UpdateAccountMcpConnectionRequest,
  ): Promise<AccountMcpConnection | AccountMcpConnectionFailure>;
  removeAccountConnection(
    id: string,
    options?: { unlessConnected?: boolean },
  ): Promise<RemoveAccountMcpConnectionResponse>;
  rewriteServerRefs(
    request: RewriteMcpServerRefsRequest,
  ): Promise<RewriteMcpServerRefsResponse>;
  disconnectAccountConnection(id: string): Promise<void>;
  setAccountConnectionTools(
    id: string,
    tools: string[] | null,
  ): Promise<AccountMcpConnection>;
  listAccountConnectionUpstreamTools(
    id: string,
  ): Promise<AccountMcpUpstreamTool[]>;
  awaitAccountConnection(
    id: string,
    options?: { timeoutMs?: number },
  ): Promise<AccountMcpConnection | AccountMcpConnectionFailure>;
  readScopeProjects(
    request: McpScopeProjectsRequest,
  ): Promise<McpScopeProjectsRead | null>;
  excludeScopeClaimProjects(
    request: McpScopeClaimProjectsExclusion,
  ): Promise<void>;
  loadIndex(): Promise<McpServersIndexFile>;
  loadServer(id: string): Promise<McpServerFileView>;
  saveServer(
    server: SaveMcpServerRequest,
    options?: DesktopMcpSaveOptions,
  ): Promise<SaveMcpServerResult>;
  listAccountConnections(): Promise<AccountMcpConnectionSummary[]>;
  deleteServer(id: string): Promise<void>;
  checkHealth(
    serverId: string,
    configId?: string,
  ): Promise<McpServerHealthCheckResult>;
  testConnection(
    serverId: string,
    configId?: string,
  ): Promise<McpServerTestConnectionResult>;
  listDetected(
    request: ListDetectedMcpServersRequest,
  ): Promise<ListDetectedMcpServersResponse>;
  cancelOAuthLogin(
    request: string | McpOAuthAttemptKey | { verificationId: string },
  ): Promise<void>;
  pollOAuthLogin(request: McpOAuthAttemptKey): Promise<McpOAuthAttemptStatus>;
  verifyOAuthConnection(
    request: VerifyMcpOAuthConnectionRequest,
  ): Promise<VerifyMcpOAuthConnectionResult>;
  startOAuthLogin(
    request: StartMcpOAuthLoginRequest & McpOAuthAttemptKey,
  ): Promise<StartDeviceMcpOAuthResult>;
  startOAuthLogin(
    request: StartMcpOAuthLoginRequest,
  ): Promise<StartMcpOAuthLoginResponse>;
  clearOAuthToken(request: ClearMcpOAuthTokenRequest): Promise<void>;
  getProxyState(): Promise<McpProxyState>;
  applyProxyPort(port: number): Promise<McpProxyState>;
  onAuthChanged?(callback: () => void): () => void;
  onProxyStatus(callback: (state: McpProxyState) => void): () => void;
  listProviderConnectors(): Promise<ProviderConnectorListResult[]>;
  openProviderConnectorSettings(request: {
    provider: ProviderConnectorProvider;
    installUrl?: string;
  }): Promise<void>;
  signInClaudeCodeServer(
    request: ClaudeCodeMcpSignInRequest,
  ): Promise<ClaudeCodeMcpSignInResult>;
  cancelClaudeCodeSignIn(signInId: string): Promise<void>;
  listCurated(): Promise<CuratedMcpServerListResponse>;
  refreshCurated(): Promise<CuratedMcpServerListResponse>;
  resolveRemoteImage?(
    url: string,
    options?: { readonly enhanced?: boolean },
  ): Promise<string | null>;
  listStatus(): Promise<McpServerStatusEntry[]>;
  getTools(
    serverId: string,
    configId?: string,
  ): Promise<McpServerToolsCacheEntry | null>;
  installForHarnesses?(
    request: DesktopMcpHarnessInstallRequest,
  ): Promise<McpServerHarnessInstalls | null>;
  retryHarnessInstall?(
    request: RetryMcpServerHarnessInstallRequest,
  ): Promise<McpServerHarnessInstalls>;
}
