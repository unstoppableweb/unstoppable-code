import type { HarnessCompatibility } from '../plugins/harness-compatibility';

export const MCP_CATALOG_API_VERSION = 1;

export const MCP_CATALOG_TRANSPORTS = ['http'] as const;

export type CuratedMcpTransport = (typeof MCP_CATALOG_TRANSPORTS)[number];

export const MCP_CATALOG_AVAILABILITIES = ['desktop'] as const;

export type CuratedMcpAvailability =
  (typeof MCP_CATALOG_AVAILABILITIES)[number];

export const MCP_CATALOG_REQUIRED_CONFIG_FIELD_KINDS = [
  'oauth-client-id',
  'oauth-client-secret',
] as const;

export type CuratedMcpRequiredConfigFieldKind =
  (typeof MCP_CATALOG_REQUIRED_CONFIG_FIELD_KINDS)[number];

export interface CuratedMcpRequiredConfigField {
  kind: CuratedMcpRequiredConfigFieldKind;
  sourceUrl?: string;
}

export interface CuratedMcpUrlOption {
  url: string;
  label: string;
  description?: string;
}

export interface CuratedMcpOAuthHints {
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  audience?: string;
  usePkce?: boolean;
  clientId?: string;
  callbackPort?: number;
}

export interface CuratedMcpServerEntry {
  harnessCompatibility?: HarnessCompatibility;
  key: string;
  name: string;
  shortDescription: string;
  longDescription?: string;
  tryNowPrompt?: string;
  logoUrl?: string;
  url: string;
  transport: CuratedMcpTransport;
  oauthHints?: CuratedMcpOAuthHints;
  platformOAuth?: boolean;
  requiredConfigFields?: CuratedMcpRequiredConfigField[];
  urlOptions?: CuratedMcpUrlOption[];
  setupInstructions?: string;
  authorName?: string;
  authorUrl?: string;
  docsUrl?: string;
  supportUrl?: string;
  privacyPolicyUrl?: string;
  categories: string[];
  popular: boolean;
  recommended?: boolean;
  sortOrder: number;
  providerConnector?: CuratedMcpProviderConnector;
  availability?: CuratedMcpAvailability;
  updatedAt: string;
}

export interface CuratedMcpProviderConnector {
  providers: CuratedMcpConnectorProvider[];
  claudeConnectorName?: string;
  codexConnectorId?: string;
}

export type CuratedMcpConnectorProvider = 'claude' | 'codex';

export interface CuratedMcpServerListResponse {
  version: number;
  servers: CuratedMcpServerEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || isStringArray(value);
}

function isOptionalPort(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= 65_535)
  );
}

export function isCuratedMcpTransport(
  value: unknown,
): value is CuratedMcpTransport {
  return (
    typeof value === 'string' &&
    MCP_CATALOG_TRANSPORTS.some((transport) => transport === value)
  );
}

export function isCuratedMcpAvailability(
  value: unknown,
): value is CuratedMcpAvailability {
  return (
    typeof value === 'string' &&
    MCP_CATALOG_AVAILABILITIES.some((availability) => availability === value)
  );
}

export function isCuratedMcpRequiredConfigFieldKind(
  value: unknown,
): value is CuratedMcpRequiredConfigFieldKind {
  return (
    typeof value === 'string' &&
    MCP_CATALOG_REQUIRED_CONFIG_FIELD_KINDS.some((kind) => kind === value)
  );
}

export function isCuratedMcpRequiredConfigField(
  value: unknown,
): value is CuratedMcpRequiredConfigField {
  return (
    isRecord(value) &&
    isCuratedMcpRequiredConfigFieldKind(value.kind) &&
    isOptionalString(value.sourceUrl)
  );
}

export function isCuratedMcpUrlOption(
  value: unknown,
): value is CuratedMcpUrlOption {
  return (
    isRecord(value) &&
    isNonEmptyString(value.url) &&
    isNonEmptyString(value.label) &&
    isOptionalString(value.description)
  );
}

export function isCuratedMcpProviderConnector(
  value: unknown,
): value is CuratedMcpProviderConnector {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.providers)) return false;
  if (
    !value.providers.every(
      (provider) => provider === 'claude' || provider === 'codex',
    )
  ) {
    return false;
  }
  return (
    isOptionalString(value.claudeConnectorName) &&
    isOptionalString(value.codexConnectorId)
  );
}

export function isCuratedMcpOAuthHints(
  value: unknown,
): value is CuratedMcpOAuthHints {
  if (!isRecord(value)) return false;
  return (
    isOptionalString(value.authorizationUrl) &&
    isOptionalString(value.tokenUrl) &&
    isOptionalStringArray(value.scopes) &&
    isOptionalString(value.audience) &&
    isOptionalBoolean(value.usePkce) &&
    isOptionalString(value.clientId) &&
    isOptionalPort(value.callbackPort)
  );
}

export function isCuratedMcpServerEntry(
  value: unknown,
): value is CuratedMcpServerEntry {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value.key) &&
    isNonEmptyString(value.name) &&
    typeof value.shortDescription === 'string' &&
    isOptionalString(value.longDescription) &&
    isOptionalString(value.tryNowPrompt) &&
    isOptionalString(value.logoUrl) &&
    isNonEmptyString(value.url) &&
    isCuratedMcpTransport(value.transport) &&
    (value.oauthHints === undefined ||
      isCuratedMcpOAuthHints(value.oauthHints)) &&
    (value.platformOAuth === undefined ||
      typeof value.platformOAuth === 'boolean') &&
    (value.providerConnector === undefined ||
      isCuratedMcpProviderConnector(value.providerConnector)) &&
    (value.availability === undefined ||
      isCuratedMcpAvailability(value.availability)) &&
    (value.requiredConfigFields === undefined ||
      (Array.isArray(value.requiredConfigFields) &&
        value.requiredConfigFields.every(isCuratedMcpRequiredConfigField))) &&
    (value.urlOptions === undefined ||
      (Array.isArray(value.urlOptions) &&
        value.urlOptions.every(isCuratedMcpUrlOption))) &&
    isOptionalString(value.setupInstructions) &&
    isOptionalString(value.authorName) &&
    isOptionalString(value.authorUrl) &&
    isOptionalString(value.docsUrl) &&
    isOptionalString(value.supportUrl) &&
    isOptionalString(value.privacyPolicyUrl) &&
    isStringArray(value.categories) &&
    typeof value.popular === 'boolean' &&
    (value.recommended === undefined ||
      typeof value.recommended === 'boolean') &&
    isFiniteNumber(value.sortOrder) &&
    typeof value.updatedAt === 'string'
  );
}

export function isCuratedMcpServerListResponse(
  value: unknown,
): value is CuratedMcpServerListResponse {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.version) &&
    Array.isArray(value.servers) &&
    value.servers.every(isCuratedMcpServerEntry)
  );
}

export interface CuratedMcpConnectionFields {
  oauthHints?: unknown;
  requiredConfigFields?: unknown;
  providerConnector?: unknown;
  urlOptions?: unknown;
  availability?: unknown;
}

function isNonEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length > 0;
}

export function curatedMcpRequiresConnection(
  entry: CuratedMcpConnectionFields,
): boolean {
  const hasRequiredConfigFields =
    Array.isArray(entry.requiredConfigFields) &&
    entry.requiredConfigFields.length > 0;
  return (
    isNonEmptyRecord(entry.oauthHints) ||
    hasRequiredConfigFields ||
    isNonEmptyRecord(entry.providerConnector) ||
    (Array.isArray(entry.urlOptions) && entry.urlOptions.length > 1)
  );
}

export function curatedMcpProviderOnly(
  entry: CuratedMcpConnectionFields,
): boolean {
  return (
    Boolean(entry.providerConnector) &&
    !curatedMcpRequiresConnection({
      oauthHints: entry.oauthHints,
      requiredConfigFields: entry.requiredConfigFields,
    })
  );
}

export function curatedMcpDesktopOnly(
  entry: CuratedMcpConnectionFields,
): boolean {
  return entry.availability === 'desktop' || curatedMcpProviderOnly(entry);
}

export function curatedMcpSignsInOnDevice(entry: {
  readonly oauthHints?: { readonly clientId?: string };
  readonly platformOAuth?: boolean;
}): boolean {
  return Boolean(entry.oauthHints?.clientId) && entry.platformOAuth !== true;
}

function canonicalMcpEndpoint(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    return undefined;
  const path =
    parsed.pathname.length > 1 && parsed.pathname.endsWith('/')
      ? parsed.pathname.slice(0, -1)
      : parsed.pathname;
  return `https://${parsed.host}${path}${parsed.search}`;
}

export function isAccountMcpCatalogEndpoint(url: string): boolean {
  return canonicalMcpEndpoint(url) !== undefined;
}

export function accountMcpCatalogKeyForUrl(
  entries: readonly CuratedMcpServerEntry[],
  url: string,
): string | undefined {
  const target = canonicalMcpEndpoint(url);
  if (target === undefined) return undefined;
  const matched: CuratedMcpServerEntry[] = [];
  for (const entry of entries) {
    const endpoints = [
      entry.url,
      ...(entry.urlOptions ?? []).map((option) => option.url),
    ];
    const canonical = endpoints.map(canonicalMcpEndpoint);
    if (!canonical.includes(target)) continue;
    const hostname = new URL(target).hostname;
    const onHost = new Set(
      canonical.filter(
        (endpoint): endpoint is string =>
          endpoint !== undefined && new URL(endpoint).hostname === hostname,
      ),
    );
    if (onHost.size !== 1) return undefined;
    matched.push(entry);
  }
  const [only] = matched;
  return matched.length === 1 &&
    only !== undefined &&
    !curatedMcpDesktopOnly(only)
    ? only.key
    : undefined;
}

export function usesCatalogOAuthClient(
  entries: readonly CuratedMcpServerEntry[],
  server: {
    readonly url?: string;
    readonly oauth?: {
      readonly clientId?: string;
      readonly callbackPort?: number;
    };
  },
): boolean {
  const { url, oauth } = server;
  if (!url || !oauth?.clientId || oauth.callbackPort === undefined)
    return false;
  const endpoint = canonicalMcpEndpoint(url);
  return (
    endpoint !== undefined &&
    entries.some(
      (entry) =>
        canonicalMcpEndpoint(entry.url) === endpoint &&
        entry.oauthHints?.clientId === oauth.clientId &&
        entry.oauthHints?.callbackPort === oauth.callbackPort,
    )
  );
}

export function isOrganizationShareableMcpServer(serverKey: string): boolean {
  return serverKey !== 'slack';
}
