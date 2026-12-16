import type { McpServerAuthStatus } from '@canopy/protocol/mcp-servers';
import type { McpOAuthStatusBinding } from './subject';
import {
  MCP_OAUTH_MISSING_REVISION,
  type McpOAuthTokenRecord,
} from './token-document';

/**
 * A secure-storage failure, structurally the same as execution-engine's
 * `SecureStorageFailure` (core-runtime may not import it). Safe to send; never
 * carries secret material.
 */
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

/** One config a status read asks about. Device and declared subjects look the same. */
export interface McpOAuthStatusSubject {
  readonly serverId: string;
  readonly configId: string;
  readonly binding: McpOAuthStatusBinding;
}

/** Non-secret facts about one config's stored sign-in (r2 §4, r3 correction 2). */
export interface McpOAuthStatusFacts {
  readonly hasStoredToken: boolean;
  /** The stored upstream URL equals the subject's binding. False without a token. */
  readonly bindingMatches: boolean;
  /** A non-empty refresh token is stored. */
  readonly hasRefreshToken: boolean;
  /** A client ID and a token URL are known, from the record or the binding. */
  readonly refreshConfigured: boolean;
  readonly expiresAt?: string;
  readonly lastError?: string;
  /** Revision of `lastError`: the record's `updatedAt`, as main reports it. */
  readonly authErrorRevision?: string;
  /** The tools-cache fingerprint input; `missing` without a record. */
  readonly revision: string;
  readonly secureStorageFailure?: McpOAuthSecureStorageFailure;
  /**
   * The record could not be judged, for a reason other than secure storage:
   * main reports it as an `error` status with this text (an unparseable
   * definition URL reads as main's caught error does).
   */
  readonly readError?: string;
}

/** The status port's outage. Callers map it to unavailable (503), never to signed out. */
export class McpOAuthStatusUnavailableError extends Error {
  constructor() {
    super('MCP sign-in status is temporarily unavailable. Try again shortly.');
    this.name = 'McpOAuthStatusUnavailableError';
  }
}

/** One subject-based facts query for device and declared (plugin) servers. Never writes. */
export interface McpOAuthStatusPort {
  /** One result per item, in order. Throws McpOAuthStatusUnavailableError on an outage. */
  statusFor(
    items: readonly McpOAuthStatusSubject[],
  ): Promise<readonly McpOAuthStatusFacts[]>;
}

/** The status a settings or preflight view gets, the same shape as main's `McpOAuthAuthStatusResult`. */
export interface McpOAuthAuthStatusResult {
  expiresAt?: string;
  secureStorageFailure?: McpOAuthSecureStorageFailure;
  status: McpServerAuthStatus;
  lastError?: string;
  authErrorRevision?: string;
  hasStoredToken?: boolean;
  canRefresh?: boolean;
}

/** What a stored record shows the status read. Holds no secret. */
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

/** The facts for one subject over a record projection; undefined means no record. */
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

/**
 * The preflight view, equal to main's `getMcpOAuthAuthStatus`
 * (oauth-token-store.ts). Deliberately fail-open (CAN-1814): it ignores the
 * upstream binding, reports `canRefresh` from the refresh token alone and
 * treats an unparseable `expiresAt` as fresh.
 */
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

/**
 * The settings view, equal to main's `getMcpOAuthAuthStatusForDefinition`
 * except that it never writes: main also clears a token stored for another
 * upstream, which is resolution's job (`clearInvalidStoredToken`).
 * `canRefresh` needs a refresh token, a client ID and a token URL; an
 * unparseable `expiresAt` reads expired.
 */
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

/** Settled with Nick (r3 §N): a usable or recoverable sign-in. */
export function isMcpOAuthStatusValid(
  result: Pick<McpOAuthAuthStatusResult, 'status' | 'canRefresh'>,
): boolean {
  return (
    result.status === 'connected' ||
    (result.status === 'expired' && result.canRefresh === true)
  );
}

/**
 * Settled with Nick (r3 §N): only a terminal state asks for sign-in. A
 * secure-storage outage is not one; `not_configured`, `unsupported` and
 * `unknown` are neither valid nor this.
 */
export function mcpOAuthStatusNeedsSignIn(
  result: Pick<
    McpOAuthAuthStatusResult,
    'status' | 'canRefresh' | 'secureStorageFailure'
  >,
): boolean {
  return (
    result.status === 'not_connected' ||
    (result.status === 'expired' && result.canRefresh !== true) ||
    (result.status === 'error' && result.secureStorageFailure === undefined)
  );
}
