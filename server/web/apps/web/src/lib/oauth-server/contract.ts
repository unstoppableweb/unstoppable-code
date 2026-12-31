import {
  AgentConnectionStatus,
  McpServer,
  type Prisma,
} from '../../../generated/client';

export const HOSTED_MCP_SERVERS = ['account', 'tasks'] as const;
export type HostedMcpServer = (typeof HOSTED_MCP_SERVERS)[number];

const PRISMA_SERVER_BY_HOSTED: Record<HostedMcpServer, McpServer> = {
  account: McpServer.ACCOUNT,
  tasks: McpServer.TASKS,
};

const HOSTED_SERVER_BY_PRISMA: Record<McpServer, HostedMcpServer> = {
  [McpServer.ACCOUNT]: 'account',
  [McpServer.TASKS]: 'tasks',
};

export function toPrismaMcpServer(server: HostedMcpServer): McpServer {
  return PRISMA_SERVER_BY_HOSTED[server];
}

export function fromPrismaMcpServer(server: McpServer): HostedMcpServer {
  return HOSTED_SERVER_BY_PRISMA[server];
}

export const MCP_SERVER_RESOURCE_PATHS: Record<HostedMcpServer, string> = {
  account: '/api/v1/mcp/account',
  tasks: '/api/v1/mcp/tasks',
};

export const OAUTH_ISSUER_PATH = '/api/v1/oauth';

function parseHttpUrl(value: string): URL | null {
  if (value.length === 0 || value.length > 2048 || !URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  return url;
}

export function serverForResourceUrl(
  resourceUrl: string,
): HostedMcpServer | null {
  const url = parseHttpUrl(resourceUrl);
  if (!url || url.href !== `${url.origin}${url.pathname}`) return null;
  for (const server of HOSTED_MCP_SERVERS) {
    if (url.pathname === MCP_SERVER_RESOURCE_PATHS[server]) return server;
  }
  return null;
}

export function isCanonicalIssuerUrl(issuerUrl: string): boolean {
  const url = parseHttpUrl(issuerUrl);
  return (
    url !== null &&
    url.pathname === OAUTH_ISSUER_PATH &&
    url.href === `${url.origin}${OAUTH_ISSUER_PATH}`
  );
}

export const TOOL_GROUPS = [
  'account',
  'digests',
  'usage',
  'billing',
  'org',
  'library',
  'work',
  'memory',
  'tasks',
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export const TOOL_ACCESS = ['read', 'write', 'destructive'] as const;
export type ToolAccess = (typeof TOOL_ACCESS)[number];

export const SERVER_TOOL_GROUPS: Record<HostedMcpServer, readonly ToolGroup[]> =
  {
    account: [
      'account',
      'digests',
      'usage',
      'billing',
      'org',
      'library',
      'work',
      'memory',
    ],
    tasks: ['account', 'tasks'],
  };

export const CONFIRMATION_CLASSES = [
  'profile',
  'settings',
  'membership',
  'sharing',
  'content',
  'task',
  'pipeline',
  'destructive',
] as const;
export type ConfirmationClass = (typeof CONFIRMATION_CLASSES)[number];
export type ConfirmationRule = 'act' | 'ask_first';

export const CONNECTION_POLICY_SCHEMA_VERSION = 3;

export const MANAGED_HOST = 'managed';

export type ConnectionPolicy = {
  schemaVersion: typeof CONNECTION_POLICY_SCHEMA_VERSION;
  groups: Partial<Record<ToolGroup, ToolAccess>>;
  tools: { disabled: string[]; enabledDefaultOff: string[] };
  organizations: {
    mode: 'all' | 'selected';
    organizationIds: string[];
    overrides: Array<{
      organizationId: string;
      access: ToolAccess;
    }>;
  };
  hosts: {
    managed: boolean;
    connected: { mode: 'all' | 'selected'; remoteIds: string[] };
    exposeNames: boolean;
  };
  projects: {
    mode: 'all' | 'selected';
    targets: Array<{ host: string; projectId: string }>;
  };
  confirmation: Record<ConfirmationClass, ConfirmationRule>;
  limits: {
    callsPerMinute: number;
    tasksPerHour: number;
    emailPerHour: number;
    liveReadsPerMinute: number;
    aiCreditCeiling: string | null;
  };
  duration: { expiresAt: string | null };
  textContentCompatibility?: boolean;
};

type IntegerBound = { min: number; max: number; default: number };

export const POLICY_LIMIT_BOUNDS = {
  callsPerMinute: { min: 1, max: 60, default: 60 },
  tasksPerHour: { min: 1, max: 10, default: 10 },
  emailPerHour: { min: 1, max: 10, default: 10 },
  liveReadsPerMinute: { min: 1, max: 6, default: 6 },
} as const satisfies Record<string, IntegerBound>;

export const POLICY_TARGET_MAX = 500;
export const MAX_TOOLS_PER_CONNECTION = 80;
export const POLICY_MAX_BYTES = 64 * 1024;
export const POLICY_DURATION_MIN_MS = 24 * 60 * 60 * 1000;
export const POLICY_DURATION_MAX_MS = 365 * 24 * 60 * 60 * 1000;

export const ACCOUNT_BASELINE_DISABLED_TOOLS = [
  'account_notification_settings_get',
  'account_public_profile_get',
  'account_public_artifacts_list',
  'public_profile_get',
] as const;

export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,45}$/;

export type PolicyCatalogEntry = {
  name: string;
  servers: readonly HostedMcpServer[];
  group: ToolGroup;
  access: ToolAccess;
  defaultOff: boolean;
  hostSupport: CatalogHostSupport | null;
};
export type CatalogHostSupport = { managed: boolean; connected: boolean };
export type PolicyToolCatalog = readonly PolicyCatalogEntry[];

export const ACCESS_TOKEN_TTL_SECONDS = 8 * 60 * 60;
export const ACCESS_TOKEN_TTL_MS = ACCESS_TOKEN_TTL_SECONDS * 1000;
export const REFRESH_FAMILY_IDLE_TTL_MS = 60 * 24 * 60 * 60 * 1000;
export const AUTHORIZATION_CODE_TTL_MS = 10 * 60 * 1000;
export const REVOCATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const AGENT_CONNECTION_BRANDS = ['canopy', 'unstoppable-code'] as const;
export type AgentConnectionBrand = (typeof AGENT_CONNECTION_BRANDS)[number];

export function isAgentConnectionBrand(
  value: string,
): value is AgentConnectionBrand {
  return AGENT_CONNECTION_BRANDS.some((brand) => brand === value);
}

export type ConnectionStatus = 'active' | 'paused' | 'revoked' | 'expired';

const CONNECTION_STATUS_BY_PRISMA: Record<
  AgentConnectionStatus,
  ConnectionStatus
> = {
  [AgentConnectionStatus.ACTIVE]: 'active',
  [AgentConnectionStatus.PAUSED]: 'paused',
  [AgentConnectionStatus.REVOKED]: 'revoked',
  [AgentConnectionStatus.EXPIRED]: 'expired',
};

const PRISMA_STATUS_BY_CONNECTION: Record<
  ConnectionStatus,
  AgentConnectionStatus
> = {
  active: AgentConnectionStatus.ACTIVE,
  paused: AgentConnectionStatus.PAUSED,
  revoked: AgentConnectionStatus.REVOKED,
  expired: AgentConnectionStatus.EXPIRED,
};

export function fromPrismaConnectionStatus(
  status: AgentConnectionStatus,
): ConnectionStatus {
  return CONNECTION_STATUS_BY_PRISMA[status];
}

export function toPrismaConnectionStatus(
  status: ConnectionStatus,
): AgentConnectionStatus {
  return PRISMA_STATUS_BY_CONNECTION[status];
}

export const CORE_ERROR_KINDS = [
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'not_found',
  'already_exists',
  'conflict',
  'failed_precondition',
  'capability_unavailable',
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'resource_exhausted',
  'internal',
] as const;
export type CoreErrorKind = (typeof CORE_ERROR_KINDS)[number];

export type OAuthStoreErrorCode =
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'invalid_request'
  | 'invalid_policy'
  | 'conflict'
  | 'not_found'
  | 'failed_precondition';

export type PolicyIssue = { path: string; code: string };

export type OAuthStoreResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: OAuthStoreErrorCode;
      issues?: readonly PolicyIssue[];
    };

export function storeOk<T>(value: T): OAuthStoreResult<T> {
  return { ok: true, value };
}

export function storeError<T>(
  error: OAuthStoreErrorCode,
  issues?: readonly PolicyIssue[],
): OAuthStoreResult<T> {
  return issues === undefined
    ? { ok: false, error }
    : { ok: false, error, issues };
}

export type OAuthDb = Prisma.TransactionClient;

export type OAuthIssuerBinding = {
  brand: AgentConnectionBrand;
  issuerUrl: string;
};

export function isConnectionEffectivelyExpired(
  connection: { expiresAt: Date | null },
  now: Date,
): boolean {
  return (
    connection.expiresAt !== null &&
    connection.expiresAt.getTime() <= now.getTime()
  );
}

export type AuditSubject = {
  userExternalId: string;
  clientId: string;
};

export const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isCanonicalUuid(value: string): boolean {
  return CANONICAL_UUID_PATTERN.test(value);
}
