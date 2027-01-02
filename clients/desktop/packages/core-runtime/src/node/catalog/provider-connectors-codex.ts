import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  ProviderConnectorEntry,
  ProviderConnectorListResult,
} from '@canopy/protocol/mcp-servers';
import type {
  CatalogProviderConnectorListResult,
  ProviderConnectorCatalogEntry,
} from '@canopy/protocol/canopy-core';

function firstNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export class CodexHomeMismatchError extends Error {
  public constructor() {
    super('The background service is configured with a different Codex home.');
    this.name = 'CodexHomeMismatchError';
  }
}

export interface ListAdvertisedCodexProviderConnectorsOptions {
  readonly codexHome?: string | null;
}

export async function listAdvertisedCodexProviderConnectors(
  catalog: readonly ProviderConnectorCatalogEntry[],
  options?: ListAdvertisedCodexProviderConnectorsOptions,
): Promise<CatalogProviderConnectorListResult> {
  const claudeAdvertised = catalog.some((entry) =>
    entry.providerConnector?.providers.includes('claude'),
  );
  const codexAdvertised = catalog
    .filter((entry) => entry.providerConnector?.providers.includes('codex'))
    .map((entry) => ({
      displayName: entry.name,
      ...(entry.providerConnector?.codexConnectorId
        ? { codexConnectorId: entry.providerConnector.codexConnectorId }
        : {}),
    }));
  const codex =
    codexAdvertised.length > 0
      ? await listCodexProviderConnectors(codexAdvertised, options)
      : { provider: 'codex' as const, connectors: [] };
  return {
    claudeAdvertised,
    codex: { ...codex, provider: 'codex' },
  };
}

const CODEX_APP_DIRECTORY_CACHE_SEGMENTS = [
  'cache',
  'codex_app_directory',
] as const;

const CODEX_APPS_TOOLS_CACHE_SEGMENTS = ['cache', 'codex_apps_tools'] as const;

const CODEX_CACHE_MAX_BYTES = 64 * 1024 * 1024;

interface CodexToolEntry {
  connector_id?: unknown;
  connector_name?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseCodexLinkedApps(parsed: unknown): ReadonlySet<string> {
  const linked = new Set<string>();
  if (!isRecord(parsed)) return linked;
  const raw: unknown = parsed.tools;
  if (!Array.isArray(raw)) return linked;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const entry: CodexToolEntry = item;
    if (typeof entry.connector_id === 'string' && entry.connector_id) {
      linked.add(entry.connector_id);
    }
    if (typeof entry.connector_name === 'string' && entry.connector_name) {
      linked.add(entry.connector_name);
    }
  }
  return linked;
}

interface CodexDirectoryEntry {
  id?: unknown;
  name?: unknown;
  installUrl?: unknown;
  isAccessible?: unknown;
  isEnabled?: unknown;
}

function codexHome(): string {
  return (
    firstNonEmpty(process.env.CODEX_HOME) ?? path.join(homedir(), '.codex')
  );
}

async function newestCacheFile(dir: string): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return undefined;
  }
  let newest: { file: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const file = path.join(dir, entry);
    try {
      const info = await stat(file);
      if (!newest || info.mtimeMs > newest.mtimeMs) {
        newest = { file, mtimeMs: info.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  return newest?.file;
}

interface AdvertisedConnector {
  displayName: string;
  codexConnectorId?: string;
}

async function listCodexProviderConnectors(
  advertised: readonly AdvertisedConnector[],
  options?: ListAdvertisedCodexProviderConnectorsOptions,
): Promise<ProviderConnectorListResult> {
  const home =
    options?.codexHome !== undefined ? options.codexHome : codexHome();
  if (home === null) {
    return {
      provider: 'codex',
      connectors: [],
      unavailableReason: 'no-directory-cache',
      detail: "Codex's app directory cache could not be read.",
    };
  }
  const file = await newestCacheFile(
    path.join(home, ...CODEX_APP_DIRECTORY_CACHE_SEGMENTS),
  );
  if (!file) {
    return {
      provider: 'codex',
      connectors: [],
      unavailableReason: 'no-directory-cache',
      detail:
        'Codex has not cached its app directory yet. Start a Codex chat once, then refresh.',
    };
  }
  let parsed: unknown;
  try {
    const info = await stat(file);
    if (info.size > CODEX_CACHE_MAX_BYTES) {
      return {
        provider: 'codex',
        connectors: [],
        unavailableReason: 'no-directory-cache',
        detail: `Codex's app directory cache is larger than ${String(
          Math.round(CODEX_CACHE_MAX_BYTES / 1_000_000),
        )} MB, so it was not read.`,
      };
    }
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return {
      provider: 'codex',
      connectors: [],
      unavailableReason: 'no-directory-cache',
      detail: "Codex's app directory cache could not be read.",
    };
  }
  const toolsFile = await newestCacheFile(
    path.join(home, ...CODEX_APPS_TOOLS_CACHE_SEGMENTS),
  );
  let linked: ReadonlySet<string> = new Set();
  let linkedAt: string | undefined;
  if (toolsFile) {
    try {
      const info = await stat(toolsFile);
      if (info.size > CODEX_CACHE_MAX_BYTES) {
        throw new Error('tools cache too large');
      }
      linkedAt = info.mtime.toISOString();
      linked = parseCodexLinkedApps(
        JSON.parse(await readFile(toolsFile, 'utf8')),
      );
    } catch {
      linkedAt = undefined;
      linked = new Set();
    }
  }

  return {
    provider: 'codex',
    connectors: parseCodexDirectory(parsed, linked, advertised),
    ...(linkedAt ? { snapshotAt: linkedAt } : {}),
  };
}

function parseCodexDirectory(
  parsed: unknown,
  linked: ReadonlySet<string>,
  advertised: readonly AdvertisedConnector[],
): ProviderConnectorEntry[] {
  const pinnedIds = new Map(
    advertised.flatMap((row) =>
      row.codexConnectorId ? [[row.codexConnectorId, row] as const] : [],
    ),
  );
  const byName = new Map(
    advertised
      .filter((row) => !row.codexConnectorId)
      .map((row) => [row.displayName, row] as const),
  );
  if (!isRecord(parsed)) return [];
  const raw: unknown = parsed.connectors;
  if (!Array.isArray(raw)) return [];
  const connectors: ProviderConnectorEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const entry: CodexDirectoryEntry = item;
    const name = typeof entry.name === 'string' ? entry.name : undefined;
    const id = typeof entry.id === 'string' ? entry.id : undefined;
    const match =
      (id ? pinnedIds.get(id) : undefined) ??
      (name ? byName.get(name) : undefined);
    if (!match || !name) continue;
    if (entry.isEnabled === false) continue;
    const connected = (id ? linked.has(id) : false) || linked.has(name);
    connectors.push({
      name,
      displayName: match.displayName,
      connected,
      status: connected ? 'Connected' : 'Not linked',
      ...(typeof entry.installUrl === 'string'
        ? { installUrl: entry.installUrl }
        : {}),
    });
  }
  return connectors;
}
