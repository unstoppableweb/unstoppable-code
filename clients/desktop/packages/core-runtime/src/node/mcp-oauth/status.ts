import type { McpServerAuthStatus } from '@canopy/protocol/mcp-servers';
import type { McpOAuthStatusBinding } from './subject';
import {
  MCP_OAUTH_MISSING_REVISION,
  type McpOAuthTokenRecord,
} from './token-document';

export interface McpOAuthSecureStorageFailure {
  readonly version: 1;
  readonly code:
    | 'SECURE_STORAGE_WRITE_REFUSED'
    | 'SECURE_STORAGE_READ_UNAVAILABLE'
    | 'SECURE_STORAGE_PROBE_FAILED'
    | 'SECURE_STORAGE_ENCRYPT_FAILED'
    | 'SECURE_STORAGE_DECRYPT_FAILED';
  readonly operation: 'read' | 'write' | 'probe';
  readonly state: 'secure' | 'unknown' | 'unavailable' | 'locked';
  readonly backend: string | null;
  readonly retryable: boolean;
}

export interface McpOAuthStatusSubject {
  readonly serverId: string;
  readonly configId: string;
  readonly binding: McpOAuthStatusBinding;
}

export interface McpOAuthStatusFacts {
  readonly hasStoredToken: boolean;
  readonly bindingMatches: boolean;
  readonly hasRefreshToken: boolean;
  readonly refreshConfigured: boolean;
  readonly expiresAt?: string;
  readonly lastError?: string;
  readonly authErrorRevision?: string;
  readonly revision: string;
  readonly secureStorageFailure?: McpOAuthSecureStorageFailure;
  readonly readError?: string;
}

export class McpOAuthStatusUnavailableError extends Error {
  constructor() {
    super('MCP sign-in status is temporarily unavailable. Try again shortly.');
    this.name = 'McpOAuthStatusUnavailableError';
  }
}

export interface McpOAuthStatusPort {
  statusFor(
    items: readonly McpOAuthStatusSubject[],
  ): Promise<readonly McpOAuthStatusFacts[]>;
}

export interface McpOAuthAuthStatusResult {
  expiresAt?: string;
  secureStorageFailure?: McpOAuthSecureStorageFailure;
  status: McpServerAuthStatus;
  lastError?: string;
  authErrorRevision?: string;
  hasStoredToken?: boolean;
  canRefresh?: boolean;
}

export interface McpOAuthRecordProjection {
  readonly upstreamUrl?: string;
  readonly hasRefreshToken: boolean;
  readonly clientIdStored: boolean;
  readonly tokenUrlStored: boolean;
  readonly expiresAt?: string;
  readonly lastError?: string;
  readonly updatedAt: string;
  readonly revision: string;
}

export function projectMcpOAuthRecord(
  record: McpOAuthTokenRecord,
  revision: string,
): McpOAuthRecordProjection {
  return {
    ...(record.upstreamUrl !== undefined
      ? { upstreamUrl: record.upstreamUrl }
      : {}),
    hasRefreshToken:
      typeof record.refreshToken === 'string' && record.refreshToken !== '',
    clientIdStored: Boolean(record.clientId?.trim()),
    tokenUrlStored: Boolean(record.tokenUrl?.trim()),
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
    updatedAt: record.updatedAt,
    revision,
  };
}

export function mcpOAuthStatusFacts(
  projection: McpOAuthRecordProjection | undefined,
  binding: McpOAuthStatusBinding,
): McpOAuthStatusFacts {
  if (!projection)
    return {
      hasStoredToken: false,
      bindingMatches: false,
      hasRefreshToken: false,
      refreshConfigured: false,
      revision: MCP_OAUTH_MISSING_REVISION,
    };
  return {
    hasStoredToken: true,
    bindingMatches:
      binding.upstreamUrl !== null &&
      projection.upstreamUrl === binding.upstreamUrl,
    hasRefreshToken: projection.hasRefreshToken,
    refreshConfigured:
      (projection.clientIdStored || binding.clientIdConfigured) &&
      (projection.tokenUrlStored || binding.tokenUrlConfigured),
    ...(projection.expiresAt !== undefined
      ? { expiresAt: projection.expiresAt }
      : {}),
    ...(projection.lastError !== undefined
      ? {
          lastError: projection.lastError,
          authErrorRevision: projection.updatedAt,
        }
      : {}),
    revision: projection.revision,
    ...(binding.upstreamUrl === null
      ? { readError: binding.upstreamUrlError ?? 'Invalid URL' }
      : {}),
  };
}

function failedStatus(
  facts: McpOAuthStatusFacts,
): McpOAuthAuthStatusResult | null {
  if (facts.secureStorageFailure)
    return {
      status: 'error',
      lastError: 'Secure storage unavailable',
      secureStorageFailure: facts.secureStorageFailure,
    };
  return null;
}

export function mcpOAuthAuthStatusForPreflight(
  facts: McpOAuthStatusFacts,
  now: number = Date.now(),
): McpOAuthAuthStatusResult {
  const failed = failedStatus(facts);
  if (failed) return failed;
  if (!facts.hasStoredToken) return { status: 'not_connected' };
  if (facts.lastError)
    return {
      status: 'error',
      lastError: facts.lastError,
      ...(facts.authErrorRevision !== undefined
        ? { authErrorRevision: facts.authErrorRevision }
        : {}),
      hasStoredToken: true,
    };
  if (facts.expiresAt && Date.parse(facts.expiresAt) <= now)
    return {
      status: 'expired',
      hasStoredToken: true,
      ...(facts.hasRefreshToken ? { canRefresh: true } : {}),
    };
  return { status: 'connected', hasStoredToken: true };
}

export function mcpOAuthAuthStatusForDefinition(
  facts: McpOAuthStatusFacts,
  now: number = Date.now(),
): McpOAuthAuthStatusResult {
  const failed = failedStatus(facts);
  if (failed) return failed;
  if (!facts.hasStoredToken) return { status: 'not_connected' };
  if (facts.readError !== undefined)
    return { status: 'error', lastError: facts.readError };
  if (!facts.bindingMatches) return { status: 'not_connected' };
  if (facts.lastError)
    return {
      status: 'error',
      lastError: facts.lastError,
      ...(facts.authErrorRevision !== undefined
        ? { authErrorRevision: facts.authErrorRevision }
        : {}),
      hasStoredToken: true,
    };
  const canRefresh = facts.hasRefreshToken && facts.refreshConfigured;
  const expired =
    facts.expiresAt &&
    (!Number.isFinite(Date.parse(facts.expiresAt)) ||
      Date.parse(facts.expiresAt) <= now);
  return {
    status: expired ? 'expired' : 'connected',
    hasStoredToken: true,
    ...(canRefresh ? { canRefresh: true } : {}),
    ...(facts.expiresAt ? { expiresAt: facts.expiresAt } : {}),
  };
}
