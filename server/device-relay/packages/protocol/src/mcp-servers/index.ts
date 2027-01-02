import type { SelectionRefOwner } from '../plugins/selection-ref-owner';
import type { HarnessCompatibility } from '../plugins/harness-compatibility';
import type { McpServerHarnessInstalls } from './harness-installs';

export * from './harness-installs';
export * from './vault-slots';

export type McpServerType = 'command' | 'http';

export type McpHttpAuthHandler = 'canopy' | 'provider' | 'account';

export type McpServerScope = 'device' | 'account';

export interface McpStandaloneHttpAuthTarget {
  kind: 'standalone';
  serverId: string;
  configId: string;
}

export interface McpPluginHttpAuthTarget {
  kind: 'plugin';
  marketplaceId: string;
  pluginName: string;
  serverName: string;
}

export type McpHttpAuthTarget =
  | McpStandaloneHttpAuthTarget
  | McpPluginHttpAuthTarget;

export function mcpHttpAuthTargetKey(target: McpHttpAuthTarget): string {
  if (target.kind === 'standalone') {
    return JSON.stringify([target.kind, target.serverId, target.configId]);
  }
  return JSON.stringify([
    target.kind,
    target.marketplaceId,
    target.pluginName,
    target.serverName,
  ]);
}

export interface McpHttpAuthPreference {
  target: McpHttpAuthTarget;
  handler: McpHttpAuthHandler;
}

export interface McpOAuthConfigData<S = string> {
  clientId?: string;
  clientSecret?: S;
  callbackPort?: number;
  vendorRegisteredRedirect?: boolean;
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  audience?: string;
  usePkce?: boolean;
}

export interface McpServerCuratedMetadata {
  key: string;
  logoUrl?: string;
  docsUrl?: string;
  supportUrl?: string;
  privacyPolicyUrl?: string;
  authorName?: string;
  authorUrl?: string;
  requiresProviderAuth?: boolean;
}

export interface McpServerDefinitionData<S = string> {
  id: string;
  name: string;
  description: string;
  type: McpServerType;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, S>;
  oauth?: McpOAuthConfigData<S>;
  curated?: McpServerCuratedMetadata;
  httpAuthHandler?: McpHttpAuthHandler;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerConfigData<S = string> {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  envVars: Record<string, S>;
  extraArgs: string[];
  extraHeaders: Record<string, S>;
  authToken?: S;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerData<S = string> {
  definition: McpServerDefinitionData<S>;
  configs: McpServerConfigData<S>[];
}

export interface McpServerConfigSummary {
  id: string;
  name: string;
  enabled: boolean;
}

export interface McpServerIndexEntry {
  harnessCompatibility?: HarnessCompatibility;
  harnessInstalls?: McpServerHarnessInstalls;
  accountConnection?: AccountMcpConnection;
  deviceCopies?: McpServerIndexEntry[];
  scope?: McpServerScope;
  authHandler?: McpHttpAuthHandler;
  accountConnectionId?: string;
  id: string;
  name: string;
  description: string;
  type: McpServerType;
  configs: McpServerConfigSummary[];
  logoUrl?: string;
  curatedKey?: string;
  urlHost?: string;
  urlScheme?: string;
  createdAt?: string;
  updatedAt: string;
}

export interface McpServerRef {
  serverId: string;
  configId: string;
  owner?: SelectionRefOwner;
}

export interface McpServerHealthCheckResult {
  serverId: string;
  configId?: string;
  status: 'healthy' | 'unhealthy' | 'needs_auth';
  statusCode?: number;
  message: string;
  responseTime?: number;
  checkedAt: string;
}

export interface McpServerTestConnectionResult {
  serverId: string;
  configId?: string;
  success: boolean;
  message: string;
  error?: string;
  endpointReachable?: boolean;
  tools?: string[];
  responseTime?: number;
}

export type McpServerAuthStatus =
  | 'unsupported'
  | 'not_configured'
  | 'not_connected'
  | 'connected'
  | 'expired'
  | 'error';

export type McpServerConnectionStatus =
  | 'connected'
  | 'auth_required'
  | 'unreachable'
  | 'unknown';

export interface McpServerStatusEntry {
  serverId: string;
  transport: 'http' | 'command';
  connectionStatus: McpServerConnectionStatus;
  reachability: 'reachable' | 'unreachable' | 'unknown';
  handler?: McpHttpAuthHandler;
  handlerSource?: 'default' | 'server' | 'override';
  configs: Array<{
    configId: string;
    authStatus: McpServerAuthStatus;
    canRefresh?: boolean;
    expiresAt?: string;
    authErrorRevision?: string;
    lastError?: string;
  }>;
  lastCheckedAt?: string;
  probeStartedAt?: string;
}

export interface ProviderConnectorEntry {
  name: string;
  displayName: string;
  connected: boolean;
  status: string;
  installUrl?: string;
}

export type ProviderConnectorProvider = 'claude' | 'codex';

const PROVIDER_CONNECTOR_MANAGE_URLS: Readonly<
  Record<ProviderConnectorProvider, string>
> = {
  claude: 'https://claude.ai/customize/connectors',
  codex: 'https://chatgpt.com/apps',
};

export function providerConnectorSettingsUrl(request: {
  readonly provider: unknown;
  readonly installUrl?: unknown;
}): string | null {
  const { provider, installUrl } = request;
  if (provider !== 'claude' && provider !== 'codex') return null;
  const target = installUrl ?? PROVIDER_CONNECTOR_MANAGE_URLS[provider];
  if (typeof target !== 'string' || !URL.canParse(target)) return null;
  const parsed = new URL(target);
  return parsed.protocol === 'https:' ? parsed.toString() : null;
}

export interface ProviderConnectorRow {
  displayName: string;
  curatedKey?: string;
  providers: Array<{
    provider: ProviderConnectorProvider;
    connected: boolean;
    pending?: boolean;
    alternateRoute?: string;
    staleSince?: string;
    unavailable?: string;
    installUrl?: string;
  }>;
}

export type ProviderConnectorUnavailableReason =
  | 'api-key-precedence'
  | 'cli-failed'
  | 'no-directory-cache';

export interface ProviderAlternateRoute {
  normalizedName: string;
  serverName: string;
}

export interface ClaudeCodeMcpServer {
  name: string;
  host?: string;
  status: 'connected' | 'needs_login' | 'failed';
}

export interface ProviderConnectorListResult {
  provider: ProviderConnectorProvider;
  connectors: ProviderConnectorEntry[];
  snapshotAt?: string;
  alternateRoutes?: ProviderAlternateRoute[];
  claudeCodeServers?: ClaudeCodeMcpServer[];
  unavailableReason?: ProviderConnectorUnavailableReason;
  detail?: string;
}

export interface DetectedMcpServerInfo {
  scope?: McpServerScope;
  authHandler?: McpHttpAuthHandler;
  accountConnectionId?: string;
  standaloneAccountFallback?: true;
  key: string;
  source: 'standalone' | 'collection' | 'bundle' | 'plugin';
  serverName: string;
  displayName: string;
  description?: string;
  type: McpServerType;
  url?: string;
  serverId?: string;
  configId?: string;
  configName?: string;
  collectionId?: string;
  bundleId?: string;
  marketplaceId?: string;
  pluginName?: string;
  pluginServerName?: string;
  pluginProvider?: 'claude' | 'codex';
  curatedKey?: string;
  enabled: boolean;
  authStatus: McpServerAuthStatus;
  canRefresh?: boolean;
  expiresAt?: string;
  authStatusLabel: string;
  canConnect: boolean;
  connectLabel?: string;
  lastError?: string;
  authErrorRevision?: string;
  httpAuthHandler?: McpHttpAuthHandler;
  httpAuthHandlerSource?: 'default' | 'server' | 'override';
  canToggleCanopyProxy?: boolean;
  canopyProxyEnabled?: boolean;
}

export interface AccountMcpConnection {
  id: string;
  serverKey: string;
  configId: string;
  displayName: string;
  status: 'PENDING' | 'CONNECTED' | 'REAUTH_REQUIRED' | 'DISCONNECTED';
  routeId: string;
  enabledTools: string[] | null;
  kind: 'CURATED' | 'CUSTOM';
  authMode?: 'OAUTH' | 'BEARER' | 'NONE';
  lastError?: string | null;
  upstreamHost?: string;
  hasExtraHeaders?: boolean;
  enabled?: boolean;
  label?: string | null;
  isDefault?: boolean;
}

export function isAccountMcpAuthorizationPending(
  connection: Pick<AccountMcpConnection, 'status' | 'lastError'>,
): boolean {
  return (
    connection.status === 'PENDING' &&
    ![
      'access_denied',
      'oauth_error',
      'browser_account_refused',
      'account_mismatch',
      'invalid_state',
    ].includes(connection.lastError ?? '')
  );
}

export const ACCOUNT_MCP_LABEL_MAX_LENGTH = 80;

export const ACCOUNT_MCP_INSTANCE_CONFIG_PREFIX = 'acct-';

export function isAccountMcpInstanceConfigId(configId: string): boolean {
  return (
    configId.startsWith(ACCOUNT_MCP_INSTANCE_CONFIG_PREFIX) &&
    configId.length > ACCOUNT_MCP_INSTANCE_CONFIG_PREFIX.length
  );
}

export function newAccountMcpInstanceConfigId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  let suffix = '';
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `${ACCOUNT_MCP_INSTANCE_CONFIG_PREFIX}${suffix}`;
}

type AccountMcpInstanceRow = Pick<
  AccountMcpConnection,
  'serverKey' | 'configId' | 'isDefault'
>;

export function accountMcpDefaultConnection<T extends AccountMcpInstanceRow>(
  rows: readonly T[],
  serverKey: string,
): T | undefined {
  const candidates = rows.filter((row) => row.serverKey === serverKey);
  return (
    candidates.find((row) => row.isDefault === true) ??
    candidates.find((row) => row.configId === 'default') ??
    (candidates.length === 1 ? candidates[0] : undefined)
  );
}

export type AccountMcpRefResolution = 'attended' | 'unattended';

export function resolveAccountMcpRef<T extends AccountMcpInstanceRow>(
  rows: readonly T[],
  ref: { serverId: string; configId: string },
  resolution: AccountMcpRefResolution = 'attended',
): T | undefined {
  const candidates = rows.filter((row) => row.serverKey === ref.serverId);
  const exact = candidates.find((row) => row.configId === ref.configId);
  if (exact) return exact;
  if (isAccountMcpInstanceConfigId(ref.configId)) return undefined;
  if (resolution === 'unattended')
    return candidates.length === 1 ? candidates[0] : undefined;
  return accountMcpDefaultConnection(candidates, ref.serverId);
}

export function pluginAccountMcpConfigId(
  directRefs: readonly { serverId: string; configId: string }[],
  serverKey: string,
  rows?: readonly { serverKey: string; configId: string }[],
): string | undefined {
  const refs = directRefs.filter((ref) => ref.serverId === serverKey);
  const named = rows
    ? refs.filter((ref) =>
        rows.some(
          (row) => row.serverKey === serverKey && row.configId === ref.configId,
        ),
      )
    : [];
  const picked = new Set(
    (named.length > 0 ? named : refs).map((ref) => ref.configId),
  );
  return picked.size === 1 ? picked.values().next().value : undefined;
}

export function resolvePluginAccountMcpServer<T extends AccountMcpInstanceRow>(
  rows: readonly T[],
  serverKey: string,
  directRefs: readonly { serverId: string; configId: string }[],
  resolution: AccountMcpRefResolution = 'attended',
): T | undefined {
  const configId = pluginAccountMcpConfigId(directRefs, serverKey, rows);
  if (configId !== undefined)
    return resolveAccountMcpRef(
      rows,
      { serverId: serverKey, configId },
      resolution,
    );
  if (resolution === 'attended')
    return accountMcpDefaultConnection(rows, serverKey);
  const candidates = rows.filter((row) => row.serverKey === serverKey);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function accountMcpConfigName(configId: string): string {
  if (configId === 'default') return 'Default';
  const words = configId.split(/[-_\s]+/).filter((word) => word.length > 0);
  if (words.length === 0) return configId;
  return words
    .map((word, index) =>
      index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word,
    )
    .join(' ');
}

export function accountMcpAccountName(
  connection: Pick<AccountMcpConnection, 'configId' | 'label'>,
): string {
  const label = connection.label?.trim();
  if (label) return label;
  return isAccountMcpInstanceConfigId(connection.configId)
    ? 'Another account'
    : accountMcpConfigName(connection.configId);
}

export function isDefaultAccountMcpConnection(
  connection: Pick<AccountMcpConnection, 'configId' | 'isDefault'>,
): boolean {
  return connection.isDefault ?? connection.configId === 'default';
}

export function accountMcpIndexEntry(
  connection: AccountMcpConnection,
): McpServerIndexEntry {
  return {
    id: connection.serverKey,
    scope: 'account',
    authHandler: 'account',
    accountConnectionId: connection.id,
    accountConnection: connection,
    ...(connection.kind === 'CURATED'
      ? { curatedKey: connection.serverKey }
      : {}),
    name: connection.displayName,
    description: '',
    type: 'http',
    updatedAt: '',
    configs: [
      {
        id: connection.configId,
        name: accountMcpAccountName(connection),
        enabled: true,
      },
    ],
  };
}

export function mergeAccountMcpInventory(
  deviceRows: McpServerIndexEntry[],
  connections: AccountMcpConnection[],
): McpServerIndexEntry[] {
  const groups = new Map<string, McpServerIndexEntry[]>();
  const byConnectionId = new Map<string, McpServerIndexEntry>();
  const byCuratedKey = new Map<string, McpServerIndexEntry>();
  for (const connection of connections
    .slice()
    .sort(
      (a, b): number =>
        Number(isDefaultAccountMcpConnection(b)) -
          Number(isDefaultAccountMcpConnection(a)) || a.id.localeCompare(b.id),
    )) {
    if (byConnectionId.has(connection.id)) continue;
    const row = accountMcpIndexEntry(connection);
    byConnectionId.set(connection.id, row);
    const group = groups.get(row.id);
    if (group) group.push(row);
    else groups.set(row.id, [row]);
    if (row.curatedKey && !byCuratedKey.has(row.curatedKey))
      byCuratedKey.set(row.curatedKey, row);
  }
  const rows: McpServerIndexEntry[] = Array.from(groups.values()).flat();
  for (const device of deviceRows) {
    const account =
      byConnectionId.get(device.accountConnectionId ?? '') ??
      byCuratedKey.get(device.curatedKey ?? '');
    if (account) {
      account.deviceCopies = [...(account.deviceCopies ?? []), device];
      account.logoUrl ??= device.logoUrl;
      account.description ||= device.description;
    } else rows.push(device);
  }
  return rows;
}

const DEVICE_SERVER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isDeviceMcpServerId = (serverId: string): boolean =>
  DEVICE_SERVER_ID.test(serverId);

export function flattenMcpServerRows(
  rows: readonly McpServerIndexEntry[],
): McpServerIndexEntry[] {
  return rows.flatMap((row): McpServerIndexEntry[] => [
    row,
    ...(row.deviceCopies ?? []),
  ]);
}

export function isAccountMcpConnectionEnabled(
  connection: Pick<AccountMcpConnection, 'enabled'>,
): boolean {
  return connection.enabled !== false;
}

export const ACCOUNT_MCP_SIGN_IN_MESSAGE =
  'Log in to use account MCP connections.';

export function accountMcpConnectionUnusableReason(
  connection: Pick<AccountMcpConnection, 'status' | 'enabled'>,
): string | null {
  if (!isAccountMcpConnectionEnabled(connection))
    return 'Account MCP connection is turned off.';
  if (connection.status !== 'CONNECTED')
    return `Account MCP connection is ${connection.status}.`;
  return null;
}

export const ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY = 'mcp-connections-v2';

export interface UpdateAccountMcpConnectionRequest {
  displayName?: string;
  customUrl?: string;
  headers?: Record<string, string>;
  bearerToken?: string | null;
  enabled?: boolean;
  label?: string | null;
  isDefault?: true;
}

export interface UpdateAccountMcpConnectionResponse {
  connection: AccountMcpConnection;
}

export interface AccountMcpUpstreamTool {
  name: string;
  title?: string;
  description?: string;
  readOnly?: boolean;
}

export interface AccountMcpUpstreamToolsResponse {
  tools: AccountMcpUpstreamTool[];
}

export const ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED = 'mcp_reauth_required';

export interface AccountMcpOAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
  tokenEndpoint?: string;
}

export const ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED =
  'client_credentials_required';

export const ACCOUNT_MCP_SIGN_IN_UNAVAILABLE = 'sign_in_unavailable';

export const ACCOUNT_MCP_ENDPOINT_REQUIRED = 'endpoint_required';

export const ACCOUNT_MCP_SIGN_IN_PATH = '/api/mcp-connections/authorize';

export function accountMcpSignInPath(state: string): string {
  return `${ACCOUNT_MCP_SIGN_IN_PATH}?${new URLSearchParams({ state }).toString()}`;
}

export function isAccountMcpSignInPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 1024) return false;
  let parsed: URL;
  try {
    parsed = new URL(value, 'https://sign-in.invalid');
  } catch {
    return false;
  }
  return (
    parsed.origin === 'https://sign-in.invalid' &&
    value.startsWith(`${ACCOUNT_MCP_SIGN_IN_PATH}?`) &&
    parsed.pathname === ACCOUNT_MCP_SIGN_IN_PATH &&
    /^\?state=[^&]+$/.test(parsed.search) &&
    !parsed.hash
  );
}

export interface AccountMcpClientSetup {
  redirectUri: string;
  issuer: string;
  clientSecretRequired: boolean;
  clientSecretAccepted: boolean;
  docsUrl?: string;
  registrationRefused?: boolean;
}

export function mcpClientMetadataDocumentPath(brandId: string): string {
  return `/mcp-connections/client-metadata/${encodeURIComponent(brandId)}`;
}

export function mcpDesktopClientMetadataDocumentPath(brandId: string): string {
  return `${mcpClientMetadataDocumentPath(brandId)}/desktop`;
}

export const MCP_DESKTOP_OAUTH_REDIRECT_URIS: readonly string[] = [
  'http://127.0.0.1:37645/oauth/callback',
];

const MAX_CLIENT_SETUP_URL_LENGTH = 4096;

function clientSetupUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_CLIENT_SETUP_URL_LENGTH)
    return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
}

export function parseAccountMcpClientSetup(
  value: unknown,
): AccountMcpClientSetup | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const record: Record<string, unknown> = { ...value };
  const redirectUri = clientSetupUrl(record.redirectUri);
  const issuer = clientSetupUrl(record.issuer);
  const docsUrl =
    record.docsUrl === undefined ? undefined : clientSetupUrl(record.docsUrl);
  if (
    redirectUri === null ||
    issuer === null ||
    docsUrl === null ||
    typeof record.clientSecretRequired !== 'boolean' ||
    typeof record.clientSecretAccepted !== 'boolean'
  )
    return null;
  return {
    redirectUri,
    issuer,
    clientSecretRequired: record.clientSecretRequired,
    clientSecretAccepted: record.clientSecretAccepted,
    ...(docsUrl === undefined ? {} : { docsUrl }),
    ...(typeof record.registrationRefused === 'boolean'
      ? { registrationRefused: record.registrationRefused }
      : {}),
  };
}

export {
  MAX_MCP_EXTRA_HEADERS,
  MAX_MCP_EXTRA_HEADER_NAME_LENGTH,
  MAX_MCP_EXTRA_HEADER_VALUE_LENGTH,
  MCP_EXTRA_HEADER_STORED_ALLOWED_STRIPPED,
  isBlockedMcpExtraHeaderName,
  mcpExtraHeadersProblem,
  parseMcpExtraHeaders,
  type McpExtraHeadersProblem,
} from './extra-headers';
export * from './availability';
export * from './command-policy';
export * from './account-selection';
export {
  managedMcpServerIdentityText,
  MANAGED_MCP_SERVER_DIGEST_LENGTH,
  MANAGED_MCP_SERVER_DIGEST_SEPARATOR,
  readManagedMcpServerNameDigest,
  type ManagedMcpServerKind,
} from './managed-server-name';
