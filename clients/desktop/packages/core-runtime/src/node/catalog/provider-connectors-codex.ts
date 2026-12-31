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

// ---------------------------------------------------------------------------
// Provider-managed MCP connectors, the part with no credential in it (moved
// from Electron main in CAN-3166 S14): which connectors the served catalog
// advertises, and Codex's own on-disk app directory. Claude's list needs
// `claude mcp list` under Electron main's spawn environment, which carries
// values only main can inject, so the caller reads Claude itself.
// ---------------------------------------------------------------------------

function firstNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Raised when the caller's expected Codex home fingerprint disagrees with the
 * daemon's resolved Codex home (CAN-9911).
 */
export class CodexHomeMismatchError extends Error {
  public constructor() {
    super('The background service is configured with a different Codex home.');
    this.name = 'CodexHomeMismatchError';
  }
}

export interface ListAdvertisedCodexProviderConnectorsOptions {
  /**
   * Resolved Codex home directory to inspect. When omitted, reads
   * `process.env.CODEX_HOME` or `os.homedir()/.codex`. When `null`, treats the
   * directory cache as unreadable without falling back to another path.
   */
  readonly codexHome?: string | null;
}

/**
 * Which providers the served catalog advertises connectors for, and Codex's
 * list narrowed to them. Claude needs no such filter (its list is already only
 * the account's connectors) but Codex reports a directory of thousands. Scoped
 * per provider: a Codex-only catalog never pays the Claude CLI cost, and a
 * Claude-only connector is never looked up in Codex's directory.
 */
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

/**
 * Codex caches the ChatGPT app directory on disk, so its connector state can be
 * read without running the CLI at all.
 *
 * The directory supplies the catalog side only: which apps exist, whether the
 * provider has disabled one, and a per-app `installUrl`, which is a better
 * Connect target than Claude's account-wide page. Linked state comes from the
 * separate tools cache below — see there for why the directory cannot supply
 * it.
 */
const CODEX_APP_DIRECTORY_CACHE_SEGMENTS = [
  'cache',
  'codex_app_directory',
] as const;

/**
 * The cache Codex writes with the tools it actually loaded — the only on-disk
 * evidence of which apps are linked to the account.
 *
 * The app directory looks like the obvious source and is not: its
 * `isAccessible` flag reads false for every entry in a real cache (3,092 of
 * 3,092 on the machine this was diagnosed against), because that file is an
 * anonymous catalog snapshot rather than account state. Keying on it reported
 * every Codex connector as unlinked no matter what the user had connected, and
 * the resulting permanent "Connect with Codex" button was indistinguishable
 * from a stale read.
 *
 * This file is also written far more often — Codex rewrites it whenever it
 * loads tools, so it reflects a link made minutes ago rather than whenever the
 * directory last happened to sync.
 */
const CODEX_APPS_TOOLS_CACHE_SEGMENTS = ['cache', 'codex_apps_tools'] as const;

/**
 * Ceiling for either Codex cache read; the measured directory is roughly 5 MB.
 *
 * Shared because both files are Codex's, both are parsed on the main thread,
 * and both are read on Plugins-page mount and on window focus.
 */
const CODEX_CACHE_MAX_BYTES = 64 * 1024 * 1024;

interface CodexToolEntry {
  connector_id?: unknown;
  connector_name?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Which apps are linked, as a set of both connector ids and connector names.
 *
 * Both are indexed because neither alone is sufficient: the id is the stable
 * join key across a provider-side rename, while a linked app that never
 * appears in the directory can still be recognised by name.
 */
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

/** Newest cache file wins; Codex keys them by a hash that changes per account. */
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

/**
 * @param advertised Display names the served catalog advertises as connectors.
 *   The directory holds thousands of apps, so something has to narrow it — and
 *   that something must be the served catalog, not a list compiled in here. A
 *   second, hand-kept copy drifted once already: a connector was advertised and
 *   not copied into this module, so Codex reported nothing for it, the row
 *   carried no install URL, and Connect fell through to the wrong provider.
 */
/** One advertised connector, as the served catalog describes it. */
interface AdvertisedConnector {
  displayName: string;
  /**
   * Exact directory id, when the catalog pins one.
   *
   * Preferred over the display name because the directory holds thousands of
   * apps and names collide; the name is also the provider's to change, while
   * the id is stable. Optional, so an entry that does not pin one still
   * matches by name.
   */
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
    // Bounded like the Claude path's output cap. This file is Codex's, not
    // Canopy's, and it is read and parsed on the main thread — the measured
    // 3,092-entry directory is ~5 MB, so the ceiling is generous while still
    // refusing to block the event loop on something pathological.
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
  // Linked state is a separate read, and its absence is not fatal: the catalog
  // is still worth showing with everything reported unlinked.
  const toolsFile = await newestCacheFile(
    path.join(home, ...CODEX_APPS_TOOLS_CACHE_SEGMENTS),
  );
  let linked: ReadonlySet<string> = new Set();
  let linkedAt: string | undefined;
  if (toolsFile) {
    try {
      const info = await stat(toolsFile);
      // Capped like the directory read. This is the file Codex rewrites most
      // often, and it is parsed on the main thread.
      if (info.size > CODEX_CACHE_MAX_BYTES) {
        throw new Error('tools cache too large');
      }
      linkedAt = info.mtime.toISOString();
      linked = parseCodexLinkedApps(
        JSON.parse(await readFile(toolsFile, 'utf8')),
      );
    } catch {
      // Nothing linked — and crucially no timestamp. `linkedAt` is assigned
      // before the parse, so leaving it set would date a state that was never
      // read: the UI would show "Status may be out of date" from seconds ago
      // while reporting nothing linked, which reads as a confident negative
      // derived from a failed read.
      linkedAt = undefined;
      linked = new Set();
    }
  }

  return {
    provider: 'codex',
    connectors: parseCodexDirectory(parsed, linked, advertised),
    // Qualifies a not-linked answer, and dates it by the file the answer
    // actually came from — the tools cache, rewritten whenever Codex loads
    // tools. Deliberately not falling back to the directory's mtime: the
    // directory says nothing about what is linked, so dating a negative by it
    // would overstate the staleness of a fresh answer and understate a
    // genuinely old one. When the tools cache could not be read there is no
    // basis for any staleness claim, so none is made.
    ...(linkedAt ? { snapshotAt: linkedAt } : {}),
  };
}

/**
 * Pull the surfaced connectors out of Codex's cached app directory, taking
 * linked state from `linked` rather than from the directory itself.
 */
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
    // An id pin wins over the name, which is the whole reason the field
    // exists: the directory holds thousands of apps and display names both
    // collide and belong to the provider to change.
    const match =
      (id ? pinnedIds.get(id) : undefined) ??
      (name ? byName.get(name) : undefined);
    if (!match || !name) continue;
    // `isEnabled` is the provider's own kill switch for the app; a disabled one
    // cannot be linked, so offering Connect for it would dead-end the user.
    if (entry.isEnabled === false) continue;
    const connected = (id ? linked.has(id) : false) || linked.has(name);
    connectors.push({
      name,
      // The catalog's name, not the directory's. Everything downstream joins
      // on what the catalog calls this connector, so an id-pinned entry whose
      // provider-side name differs — the exact case the pin exists for — would
      // otherwise never match its own row: no install URL, permanently "not
      // linked", and Connect falling through to the generic directory page.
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
