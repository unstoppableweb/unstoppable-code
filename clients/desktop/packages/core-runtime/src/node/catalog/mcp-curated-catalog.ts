import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';
import {
  MCP_CATALOG_API_VERSION,
  isCuratedMcpServerListResponse,
  type CuratedMcpOAuthHints,
  type CuratedMcpProviderConnector,
  type CuratedMcpServerEntry,
  type CuratedMcpServerListResponse,
} from '@canopy/protocol/mcp-catalog';

export const CORE_CURATED_CATALOG_MAX_AGE_MS = 60 * 60_000;

interface CuratedCatalogCacheFile {
  version: 1;
  fetchedAt: string;
  servers: CuratedMcpServerEntry[];
}

const EMPTY_RESPONSE: CuratedMcpServerListResponse = {
  version: MCP_CATALOG_API_VERSION,
  servers: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeOAuthHints(
  hints: CuratedMcpOAuthHints | undefined,
): CuratedMcpOAuthHints | undefined {
  if (!hints) return undefined;
  const normalized: CuratedMcpOAuthHints = {
    ...(hints.authorizationUrl !== undefined
      ? { authorizationUrl: hints.authorizationUrl }
      : {}),
    ...(hints.tokenUrl !== undefined ? { tokenUrl: hints.tokenUrl } : {}),
    ...(hints.scopes !== undefined ? { scopes: [...hints.scopes] } : {}),
    ...(hints.audience !== undefined ? { audience: hints.audience } : {}),
    ...(hints.usePkce !== undefined ? { usePkce: hints.usePkce } : {}),
    ...(hints.clientId !== undefined ? { clientId: hints.clientId } : {}),
    ...(hints.callbackPort !== undefined
      ? { callbackPort: hints.callbackPort }
      : {}),
  };
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeProviderConnector(
  connector: CuratedMcpProviderConnector | undefined,
): CuratedMcpProviderConnector | undefined {
  if (!connector) return undefined;
  return {
    providers: [...connector.providers],
    ...(connector.claudeConnectorName !== undefined
      ? { claudeConnectorName: connector.claudeConnectorName }
      : {}),
    ...(connector.codexConnectorId !== undefined
      ? { codexConnectorId: connector.codexConnectorId }
      : {}),
  };
}

function normalizeServer(server: CuratedMcpServerEntry): CuratedMcpServerEntry {
  const oauthHints = normalizeOAuthHints(server.oauthHints);
  const providerConnector = normalizeProviderConnector(
    server.providerConnector,
  );
  return {
    harnessCompatibility: parseHarnessCompatibility(
      server.harnessCompatibility,
    ),
    key: server.key.trim(),
    name: server.name.trim(),
    shortDescription: server.shortDescription.trim(),
    ...(server.tryNowPrompt !== undefined
      ? { tryNowPrompt: server.tryNowPrompt }
      : {}),
    ...(server.longDescription !== undefined
      ? { longDescription: server.longDescription }
      : {}),
    ...(server.logoUrl !== undefined ? { logoUrl: server.logoUrl } : {}),
    url: server.url,
    transport: 'http',
    ...(oauthHints ? { oauthHints } : {}),
    ...(server.platformOAuth === true ? { platformOAuth: true } : {}),
    ...(providerConnector ? { providerConnector } : {}),
    ...(server.availability !== undefined
      ? { availability: server.availability }
      : {}),
    ...(server.requiredConfigFields !== undefined
      ? {
          requiredConfigFields: server.requiredConfigFields.map((field) => ({
            ...field,
          })),
        }
      : {}),
    ...(server.urlOptions !== undefined
      ? { urlOptions: server.urlOptions.map((option) => ({ ...option })) }
      : {}),
    ...(server.setupInstructions !== undefined
      ? { setupInstructions: server.setupInstructions }
      : {}),
    ...(server.authorName !== undefined
      ? { authorName: server.authorName }
      : {}),
    ...(server.authorUrl !== undefined ? { authorUrl: server.authorUrl } : {}),
    ...(server.docsUrl !== undefined ? { docsUrl: server.docsUrl } : {}),
    ...(server.supportUrl !== undefined
      ? { supportUrl: server.supportUrl }
      : {}),
    ...(server.privacyPolicyUrl !== undefined
      ? { privacyPolicyUrl: server.privacyPolicyUrl }
      : {}),
    categories: [...server.categories],
    popular: server.popular,
    ...(server.recommended === true ? { recommended: true } : {}),
    sortOrder: server.sortOrder,
    updatedAt: server.updatedAt,
  };
}

export function normalizeCoreCuratedCatalogResponse(
  value: unknown,
): CuratedMcpServerListResponse | null {
  if (
    !isCuratedMcpServerListResponse(value) ||
    value.version !== MCP_CATALOG_API_VERSION
  ) {
    return null;
  }
  const servers = value.servers.map(normalizeServer);
  if (
    servers.some(
      (server) => server.key.length === 0 || server.name.length === 0,
    )
  ) {
    return null;
  }
  return { version: MCP_CATALOG_API_VERSION, servers };
}

export interface CoreMcpCuratedCatalogOptions {
  readonly dataRoot: string;
  /** Fetch the raw JSON response from Canopy Cloud, or return null if unavailable. */
  readonly fetchRawCatalog: () => Promise<unknown>;
  readonly maxAgeMs?: number;
  readonly now?: () => Date;
}

export interface CoreMcpCuratedCatalogService {
  list(): Promise<CuratedMcpServerListResponse>;
  refresh(): Promise<CuratedMcpServerListResponse>;
}

/**
 * Pure Node curated MCP catalog cache and fetcher for core-daemon.
 * Reads and writes `<dataRoot>/mcp-servers/curated-catalog.json` with a 1-hour TTL,
 * retaining the last valid catalog offline.
 */
export function createCoreMcpCuratedCatalogService(
  options: CoreMcpCuratedCatalogOptions,
): CoreMcpCuratedCatalogService {
  const cachePath = join(
    options.dataRoot,
    'mcp-servers',
    'curated-catalog.json',
  );
  const maxAgeMs = options.maxAgeMs ?? CORE_CURATED_CATALOG_MAX_AGE_MS;
  const nowFn = options.now ?? ((): Date => new Date());

  const readCache = async (): Promise<CuratedCatalogCacheFile | null> => {
    try {
      const parsed: unknown = JSON.parse(await readFile(cachePath, 'utf8'));
      if (!isRecord(parsed)) return null;
      const normalized = normalizeCoreCuratedCatalogResponse({
        version: parsed.version,
        servers: parsed.servers,
      });
      if (
        parsed.version !== 1 ||
        typeof parsed.fetchedAt !== 'string' ||
        !normalized
      ) {
        return null;
      }
      return {
        version: 1,
        fetchedAt: parsed.fetchedAt,
        servers: normalized.servers,
      };
    } catch {
      return null;
    }
  };

  const writeCache = async (
    response: CuratedMcpServerListResponse,
    fetchedAt: string,
  ): Promise<void> => {
    await mkdir(dirname(cachePath), { recursive: true });
    const cache: CuratedCatalogCacheFile = {
      version: 1,
      fetchedAt,
      servers: response.servers,
    };
    await writeFile(cachePath, JSON.stringify(cache, null, 2), 'utf8');
  };

  const cacheResponse = (
    cache: CuratedCatalogCacheFile | null,
  ): CuratedMcpServerListResponse =>
    cache
      ? { version: MCP_CATALOG_API_VERSION, servers: cache.servers }
      : EMPTY_RESPONSE;

  const cacheIsFresh = (
    cache: CuratedCatalogCacheFile,
    nowMs: number,
  ): boolean => {
    const fetchedAt = Date.parse(cache.fetchedAt);
    return Number.isFinite(fetchedAt) && nowMs - fetchedAt < maxAgeMs;
  };

  const fetchCatalog = async (
    now: Date,
  ): Promise<CuratedMcpServerListResponse | null> => {
    try {
      const raw = await options.fetchRawCatalog();
      const normalized = normalizeCoreCuratedCatalogResponse(raw);
      if (!normalized) return null;
      try {
        await writeCache(normalized, now.toISOString());
      } catch {
        // A read-only or temporarily unavailable cache must not hide live data.
      }
      return normalized;
    } catch {
      return null;
    }
  };

  return {
    async list(): Promise<CuratedMcpServerListResponse> {
      const now = nowFn();
      const cache = await readCache();
      if (cache && cacheIsFresh(cache, now.getTime())) {
        return cacheResponse(cache);
      }
      return (await fetchCatalog(now)) ?? cacheResponse(cache);
    },
    async refresh(): Promise<CuratedMcpServerListResponse> {
      const now = nowFn();
      return (await fetchCatalog(now)) ?? cacheResponse(await readCache());
    },
  };
}
