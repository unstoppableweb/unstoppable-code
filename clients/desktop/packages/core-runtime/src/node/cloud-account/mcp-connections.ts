import {
  accountMcpDefaultConnection,
  resolveAccountMcpRef,
} from '@canopy/protocol/mcp-servers';
import type {
  FindMcpAccountConnection,
  McpAccountConnectionLookupTarget,
  McpToolsSourceFingerprintAccountConnection,
} from '../catalog/mcp-server-fingerprint';
import {
  cloudAccountCredentialDigest,
  type CloudAccountAuthority,
} from './authority';
import type { CloudJsonRequest } from './availability';
import { hasCloudAccountCredential } from './record';

const MCP_CONNECTIONS_PATH = '/api/v1/mcp-connections';
const MCP_CONNECTIONS_CAPABILITY = 'mcp-connections-v1';
const DEFAULT_CACHE_TTL_MS = 60_000;
const ROUTE_ID_RE = /^[a-zA-Z0-9_-]+$/;
const VALID_STATUSES = new Set([
  'PENDING',
  'CONNECTED',
  'REAUTH_REQUIRED',
  'DISCONNECTED',
]);

/**
 * Narrow projection of one account MCP connection row: identifiers and flags
 * only — never tokens, credentials, or upstream URLs.
 */
export interface CloudAccountMcpConnectionRow {
  readonly id: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly routeId: string;
  readonly kind: 'CURATED' | 'CUSTOM';
  readonly enabledTools: readonly string[] | null;
  readonly enabled?: boolean;
  readonly isDefault?: boolean;
}

export interface CloudAccountMcpConnectionReader {
  /**
   * Look up the matching live account MCP connection for `target`, returning
   * only the identifiers and flags needed for tools-cache fingerprinting.
   * Returns `undefined` when signed out, offline, or unsupported.
   */
  readonly find: FindMcpAccountConnection;
  /** Drop any cached connection rows (called on shutdown). */
  readonly clear: () => void;
}

export interface CloudAccountMcpConnectionReaderOptions {
  readonly authority: Pick<CloudAccountAuthority, 'read'>;
  readonly request: CloudJsonRequest;
  /** False for local-only builds with no Cloud endpoint: makes no request. */
  readonly enabled: boolean;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConnectionRow(
  value: unknown,
): CloudAccountMcpConnectionRow | null {
  if (!isRecord(value)) return null;
  const {
    id,
    serverKey,
    configId,
    routeId,
    status,
    kind,
    enabledTools,
    enabled,
    isDefault,
  } = value;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof serverKey !== 'string' ||
    serverKey.length === 0 ||
    typeof configId !== 'string' ||
    configId.length === 0 ||
    typeof routeId !== 'string' ||
    !ROUTE_ID_RE.test(routeId) ||
    typeof status !== 'string' ||
    !VALID_STATUSES.has(status) ||
    (kind !== 'CURATED' && kind !== 'CUSTOM')
  ) {
    return null;
  }
  if (
    enabledTools !== null &&
    !(
      Array.isArray(enabledTools) &&
      enabledTools.every((tool): tool is string => typeof tool === 'string')
    )
  ) {
    return null;
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') return null;
  if (isDefault !== undefined && typeof isDefault !== 'boolean') return null;

  return {
    id,
    serverKey,
    configId,
    routeId,
    kind,
    enabledTools: enabledTools === null ? null : [...enabledTools],
    ...(enabled !== undefined ? { enabled } : {}),
    ...(isDefault !== undefined ? { isDefault } : {}),
  };
}

/**
 * Match one account MCP connection using the exact same precedence as Electron:
 * an explicit `accountConnectionId` is authoritative; otherwise a `curatedKey`
 * resolves among `CURATED` rows via `resolveAccountMcpRef` /
 * `accountMcpDefaultConnection`.
 */
export function matchCloudAccountMcpConnection<
  T extends Pick<
    CloudAccountMcpConnectionRow,
    'id' | 'serverKey' | 'configId' | 'kind' | 'isDefault'
  >,
>(rows: readonly T[], target: McpAccountConnectionLookupTarget): T | undefined {
  if (target.accountConnectionId) {
    return rows.find((row) => row.id === target.accountConnectionId);
  }
  if (!target.curatedKey) return undefined;
  const curated = rows.filter((row) => row.kind === 'CURATED');
  if (target.configId === undefined) {
    return accountMcpDefaultConnection(curated, target.curatedKey);
  }
  return resolveAccountMcpRef(
    curated,
    { serverId: target.curatedKey, configId: target.configId },
    'attended',
  );
}

function projectFingerprintConnection(
  row: CloudAccountMcpConnectionRow,
): McpToolsSourceFingerprintAccountConnection {
  return {
    id: row.id,
    routeId: row.routeId,
    enabledTools: row.enabledTools === null ? null : [...row.enabledTools],
    ...(row.enabled !== undefined ? { enabled: row.enabled } : {}),
  };
}

function hasMcpConnectionsCapability(
  entry: Readonly<Record<string, unknown>>,
): boolean {
  const capabilities = entry['capabilities'];
  if (!Array.isArray(capabilities)) {
    // Entries provisioned without a capabilities list fall through to the
    // endpoint, which responds non-2xx if unsupported.
    return true;
  }
  return capabilities.includes(MCP_CONNECTIONS_CAPABILITY);
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Daemon-side read-only account MCP connection reader backed by the daemon's
 * vaulted Cloud account authority and existing `CloudJsonRequest` transport.
 * Keeps the bearer credential strictly inside `cloud-account` and returns only
 * connection identifiers and flags.
 */
export function createCloudAccountMcpConnectionReader(
  options: CloudAccountMcpConnectionReaderOptions,
): CloudAccountMcpConnectionReader {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  let cache:
    | {
        readonly ownerKey: string;
        readonly expiresAt: number;
        readonly rows: readonly CloudAccountMcpConnectionRow[];
      }
    | undefined;
  let pending:
    | {
        readonly ownerKey: string;
        readonly promise: Promise<
          readonly CloudAccountMcpConnectionRow[] | undefined
        >;
      }
    | undefined;

  const clear = (): void => {
    cache = undefined;
    pending = undefined;
  };

  const listRows = async (
    signal?: AbortSignal,
  ): Promise<readonly CloudAccountMcpConnectionRow[] | undefined> => {
    if (!options.enabled || signal?.aborted) return undefined;
    const read = await options.authority.read();
    if (
      read.kind !== 'ok' ||
      !read.record ||
      !hasCloudAccountCredential(read.record) ||
      read.sessionExpired
    ) {
      clear();
      return undefined;
    }
    if (!hasMcpConnectionsCapability(read.record.entry)) {
      return undefined;
    }
    const credentialDigest = cloudAccountCredentialDigest(read.record.apiKey);
    const ownerKey = `${String(read.credentialGeneration)}:${read.record.accountId ?? ''}:${credentialDigest}`;
    if (cache && cache.ownerKey === ownerKey && cache.expiresAt > now()) {
      return cache.rows;
    }
    if (pending?.ownerKey === ownerKey) {
      return awaitWithSignal(pending.promise, signal);
    }
    const askedGeneration = read.credentialGeneration;
    const askedAccountId = read.record.accountId;
    const apiKey = read.record.apiKey;
    const promise = (async (): Promise<
      readonly CloudAccountMcpConnectionRow[] | undefined
    > => {
      let response;
      try {
        response = await options.request({
          path: MCP_CONNECTIONS_PATH,
          apiKey,
        });
      } catch {
        return undefined;
      }
      if (response.status < 200 || response.status > 299) {
        return undefined;
      }
      if (
        !isRecord(response.body) ||
        !Array.isArray(response.body['connections'])
      ) {
        return undefined;
      }
      const rows: CloudAccountMcpConnectionRow[] = [];
      for (const rawRow of response.body['connections']) {
        const parsed = parseConnectionRow(rawRow);
        if (!parsed) return undefined;
        rows.push(parsed);
      }
      // Verify the account/credential did not change while the request was in flight.
      const latest = await options.authority.read();
      if (
        latest.kind !== 'ok' ||
        !latest.record ||
        latest.sessionExpired ||
        latest.credentialGeneration !== askedGeneration ||
        latest.record.accountId !== askedAccountId ||
        cloudAccountCredentialDigest(latest.record.apiKey) !== credentialDigest
      ) {
        return undefined;
      }
      cache = {
        ownerKey,
        rows,
        expiresAt: now() + cacheTtlMs,
      };
      return rows;
    })();
    pending = { ownerKey, promise };
    try {
      return await awaitWithSignal(promise, signal);
    } finally {
      if (pending?.promise === promise) pending = undefined;
    }
  };

  return {
    async find(
      target: McpAccountConnectionLookupTarget,
      signal?: AbortSignal,
    ): Promise<McpToolsSourceFingerprintAccountConnection | undefined> {
      if (!target.accountConnectionId && !target.curatedKey) {
        return undefined;
      }
      const rows = await listRows(signal);
      if (!rows) return undefined;
      const matched = matchCloudAccountMcpConnection(rows, target);
      return matched ? projectFingerprintConnection(matched) : undefined;
    },
    clear,
  };
}
