import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
} from '@canopy/core-runtime/storage';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import {
  environmentPluginCacheRoots,
  PluginCachePathOutsideRootsError,
  pluginCacheHostPathsNamed,
  pluginCacheRootDigest,
  projectPluginCacheHostPaths,
  resolvePluginCacheHostPaths,
  type PluginCacheRootPaths,
} from '@canopy/core-runtime/node/catalog/plugin-cache-paths';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import {
  MARKETPLACE_SCAN_TEXT_MAX,
  WORKER_CATALOG_CACHE_CODES,
  WORKER_CATALOG_CACHE_ROOTS,
  WorkerMarketplaceScanParamsSchema,
  MarketplaceScanSourcesSchema,
  type MarketplaceScanRequest,
  type MarketplaceScanSource,
  WORKER_CATALOG_CACHE_PATH_KEY_PATTERN,
  WorkerCatalogCacheCatalogSchema,
  WorkerCatalogCacheIndexSchema,
  type CatalogPluginComponentTarget,
  type WorkerCatalogCacheRootDigests,
  type WorkerCatalogCacheToken,
} from '@canopy/protocol/canopy-core';
import {
  decodePluginCatalog,
  decodePluginCacheIndex,
  readPluginCatalog,
  readPluginCatalogAsync,
  readPluginCacheIndex,
  readPluginCacheIndexAsync,
  type PluginCacheIndex,
} from '@canopy/execution-engine/node/plugins/catalog-read-health';
import type {
  MarketplaceInfo,
  PluginInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import { stripPluginSourceCredentials } from '@canopy/execution-engine/node/plugins/plugin-copy';
import { observePluginCopyReferences } from '@canopy/execution-engine/node/plugins/plugin-copy-references';
import {
  daemonCatalogCacheRoute,
  type CatalogCacheSettlement,
} from '../lib/daemon-catalog-cache-route';
import { isPathInside } from '../lib/path-safety';
import { getDataDir } from '../lib/paths';
import { getBundledPluginsDir } from '../pipelines/config-paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { taintPluginCopyEvidence } from './plugin-copy-provider-evidence';

export function readPluginCatalogHealth(): ReturnType<
  typeof readPluginCatalog
> {
  const result = readPluginCatalog(join(getDataDir(), 'plugins-cache.json'));
  if (
    result.state !== 'absent' &&
    (result.state !== 'valid' || result.recovered)
  )
    taintPluginCopyEvidence();
  if (result.state === 'valid') redactPluginCatalogProvenance(result.data);
  return result;
}

export async function readPluginCatalogHealthAsync(): ReturnType<
  typeof readPluginCatalogAsync
> {
  const result = await readPluginCatalogAsync(
    join(getDataDir(), 'plugins-cache.json'),
  );
  if (
    result.state !== 'absent' &&
    (result.state !== 'valid' || result.recovered)
  )
    taintPluginCopyEvidence();
  if (result.state === 'valid') redactPluginCatalogProvenance(result.data);
  return result;
}

export function readPluginIndexHealth(): ReturnType<
  typeof readPluginCacheIndex
> {
  const result = readPluginCacheIndex(
    join(getDataDir(), 'plugin-cache-index.json'),
  );
  if (
    result.state !== 'absent' &&
    (result.state !== 'valid' || result.recovered)
  )
    taintPluginCopyEvidence();
  return result;
}

export async function readPluginIndexHealthAsync(): ReturnType<
  typeof readPluginCacheIndexAsync
> {
  const result = await readPluginCacheIndexAsync(
    join(getDataDir(), 'plugin-cache-index.json'),
  );
  if (result.state !== 'absent' && result.recovered) taintPluginCopyEvidence();
  return result;
}

/** The daemon module storage-ownership.yaml admits for both documents. */
const DAEMON_WRITER_MODULE =
  'packages/core-runtime/src/node/catalog/plugin-cache-store.ts';
const generations = new Map<string, number>();
/**
 * The daemon publication token main last learned (CAN-9911 T03). Every
 * publication main makes moves its own generation too, so while an
 * observation is current by generation this is what the daemon held then.
 */
let daemonToken: WorkerCatalogCacheToken | null = null;
/** A token no daemon run issues or accepts: its holder must learn the current one. */
const UNOBSERVED_TOKEN: WorkerCatalogCacheToken = {
  instance: 'unobserved',
  revision: 0,
  // Matches no pair of documents, so an earlier-run check never accepts it.
  digest: '0'.repeat(64),
};
export interface CatalogObservation {
  readonly root: string;
  readonly generation: number;
}
export type CatalogPublicationOutcome = {
  readonly document: 'plugins_cache' | 'plugin_cache_index';
  readonly state: 'not_installed' | 'durable' | 'installed_uncertain';
  readonly committed?: PluginsCache | PluginCacheIndex;
  readonly installedCandidate?: PluginsCache | PluginCacheIndex;
};
export class CatalogPublicationError extends Error {
  declare public readonly cause: unknown;
  public constructor(
    cause: unknown,
    public readonly outcomes: readonly CatalogPublicationOutcome[],
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
    this.name = 'CatalogPublicationError';
  }
}
/**
 * A publication that may have installed: the daemon reported an uncertain
 * install, or its reply was lost after the send. Callers that already treat
 * a storage outcome as unknown (D8) handle it the same way.
 */
export class CatalogPublicationUncertainError extends StorageOutcomeUnknownError {
  public constructor(
    message: string,
    document: CatalogPublicationOutcome['document'],
  ) {
    super('directory_flush', undefined, document);
    this.message = message;
  }
}

/**
 * A publication stopped before any write by a proven daemon outage (latched,
 * unreachable host/session, another data folder, or lapsed lease). Keeps the
 * plain Error message for existing callers while letting window IPC handlers
 * classify the outage consistently.
 */
export class CatalogPublicationOutageError extends Error {
  public readonly outage: string;

  public constructor(message: string, outage: string) {
    super(message);
    this.name = 'CatalogPublicationOutageError';
    this.outage = outage;
  }
}
interface PublicationScope {
  active: boolean;
  root: string;
  outcomes: CatalogPublicationOutcome[];
}
const publication = new AsyncLocalStorage<PublicationScope>();
interface ScanScope {
  active: boolean;
  observation: CatalogObservation;
}
const scan = new AsyncLocalStorage<ScanScope>();
let tail: Promise<unknown> = Promise.resolve();
let onChange: () => void = () => undefined;

export function setPluginCatalogChangeListener(listener: () => void): void {
  onChange = listener;
}

export function observePluginCatalog(): CatalogObservation {
  const root = resolve(getDataDir());
  return { root, generation: generations.get(root) ?? 0 };
}

export function isPluginCatalogObservationCurrent(
  observation: CatalogObservation,
): boolean {
  const current = observePluginCatalog();
  return (
    current.root === observation.root &&
    current.generation === observation.generation
  );
}

export function assertPluginCatalogObservation(
  observation: CatalogObservation,
): void {
  if (!isPluginCatalogObservationCurrent(observation)) {
    throw new Error(
      'Plugin catalog changed during discovery. Retry with a fresh scan.',
    );
  }
}

/**
 * Validates a catalog read taken after this call. Within a scan, the scan's
 * own provider effects keep it valid; any other catalog change voids it.
 */
export function pluginCatalogReadValidator(): () => boolean {
  const currentScan = scan.getStore();
  if (currentScan?.active)
    return () =>
      currentScan.active &&
      isPluginCatalogObservationCurrent(currentScan.observation);
  const observation = observePluginCatalog();
  return () => isPluginCatalogObservationCurrent(observation);
}

/** Discovery may intentionally deregister a rejected provider; never replay that effect to rescan. */
export async function withPluginCatalogScan<T>(
  work: () => Promise<T>,
): Promise<{ value: T; observation: CatalogObservation }> {
  const scope: ScanScope = {
    active: true,
    observation: observePluginCatalog(),
  };
  try {
    const value = await scan.run(scope, work);
    return { value, observation: scope.observation };
  } finally {
    scope.active = false;
  }
}

function advanceGeneration(root: string): void {
  generations.set(root, (generations.get(root) ?? 0) + 1);
}

/** Provider/payload attempts can change visible state even when they throw. */
export function notePluginCatalogEffects(): void {
  const currentScan = scan.getStore();
  const followsOwnEffect =
    currentScan?.active &&
    isPluginCatalogObservationCurrent(currentScan.observation);
  advanceGeneration(resolve(getDataDir()));
  // Only an uninterrupted observation may follow its own effect. A foreign
  // publication/invalidation stays stale even if another owned effect follows.
  if (currentScan && followsOwnEffect)
    currentScan.observation = observePluginCatalog();
  onChange();
}

/**
 * The daemon owns both catalog documents (CAN-9911 T03). Plugin changes stay
 * blocked unless the ownership table admits exactly that writer, so a table
 * that still names Electron main can never meet a main without a writer.
 */
export function assertPluginCatalogAdmission(): void {
  for (const namespace of ['plugins_cache', 'plugin_cache_index'] as const) {
    assertAdmittedWriter(
      namespace,
      'daemon',
      DAEMON_WRITER_MODULE,
      STORAGE_OWNERSHIP,
    );
  }
}

export function assertPluginPayloadAdmission(): void {
  assertAdmittedWriter(
    'plugin_cache',
    'electron_main',
    'main/plugins/plugin-service',
    STORAGE_OWNERSHIP,
  );
  assertPluginCatalogAdmission();
}

/** Only a legacy catalog waits for its explicit revalidation. Damaged, newer and unreadable files are read best-effort and rewritten by the next change (CAN-4481). */
export function assertPluginCatalogHealth(allowLegacy = false): void {
  if (!allowLegacy) assertCurrentCatalogVersion(readPluginCatalogHealth());
}

export async function assertPluginCatalogHealthAsync(): Promise<void> {
  assertCurrentCatalogVersion(await readPluginCatalogHealthAsync());
}

function assertCurrentCatalogVersion(
  health: ReturnType<typeof readPluginCatalog>,
): void {
  if (health.state !== 'legacy') return;
  throw new Error(
    "Couldn't use the plugin catalog because it is legacy. Plugin changes and execution are blocked.",
  );
}

/** One slot includes validation, both documents when requested, and their settled notification. */
export function updatePluginCatalog<T>(work: () => Promise<T> | T): Promise<T> {
  const parent = publication.getStore();
  if (parent?.active) return Promise.resolve().then(work);
  const result = tail.then(async () => {
    const scope: PublicationScope = {
      active: true,
      root: resolve(getDataDir()),
      outcomes: [],
    };
    try {
      return await publication.run(scope, work);
    } catch (error) {
      throw new CatalogPublicationError(error, [...scope.outcomes]);
    } finally {
      scope.active = false;
      if (scope.outcomes.some((outcome) => outcome.state !== 'not_installed'))
        onChange();
    }
  });
  tail = result.catch(() => undefined);
  return result;
}

/** Apply to fresh decoded documents so old catalogs are safe before any publication. */
function redactPluginCatalogProvenance(cache: PluginsCache): void {
  for (const marketplace of cache.marketplaces)
    for (const plugin of marketplace.plugins)
      for (const provenance of [
        plugin.provenance,
        plugin.facets.claude?.provenance,
        plugin.facets.codex?.provenance,
        plugin.facets.codexCompatibility?.provenance,
      ])
        if (provenance)
          provenance.sourceUrl = stripPluginSourceCredentials(
            provenance.sourceUrl,
          );
}

/**
 * Validates a catalog the way its publication will, without writing. The
 * daemon repeats this against the stored document when it publishes.
 */
export function normalizePluginCatalog(
  cache: PluginsCache,
  advanceProviderStamp = false,
): PluginsCache {
  const previous = readPluginCatalogHealth();
  const latest = previous.state === 'valid' ? previous.data : undefined;
  const outgoing = decodePluginCatalog({
    ...latest,
    ...cache,
    lastProviderRefreshAt: advanceProviderStamp
      ? cache.lastProviderRefreshAt
      : latest?.lastProviderRefreshAt,
  });
  if (outgoing.state !== 'valid')
    throw new Error(
      "Couldn't save the plugin catalog because the updated data doesn't match the supported format. The existing file hasn't changed.",
    );
  // Every catalog writer redacts provenance, including retained rows in pair writes.
  redactPluginCatalogProvenance(outgoing.data);
  const serializable: unknown = JSON.parse(JSON.stringify(outgoing.data));
  const committed = decodePluginCatalog(serializable);
  if (committed.state !== 'valid')
    throw new Error('Normalized plugin catalog is not serializable.');
  return committed.data;
}

export function normalizePluginCacheIndex(
  index: PluginCacheIndex,
): PluginCacheIndex {
  const serializable: unknown = JSON.parse(JSON.stringify(index));
  const outgoing = decodePluginCacheIndex(serializable);
  if (outgoing.state !== 'valid')
    throw new Error(
      "Couldn't save the plugin cache index because the updated data doesn't match the supported format. The existing file hasn't changed.",
    );
  return outgoing.data;
}

/** This host's spelling of every root a publication may reference. */
function publicationRoots(root: string): PluginCacheRootPaths {
  const codexHome = resolveCodexHomeFromEnvironment();
  return {
    ...environmentPluginCacheRoots(),
    bundledPlugins: getBundledPluginsDir(),
    ...(codexHome !== null && { codexHome }),
    data: root,
  };
}

/**
 * A provider diagnostic cut to `max` characters, so one long row can't fail
 * the whole scan request's schema. Never splits a surrogate pair.
 */
export function boundScanDiagnostic(
  text: string | undefined,
  max = MARKETPLACE_SCAN_TEXT_MAX,
): string | undefined {
  if (text === undefined || text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\u2026`;
}

/** Whether every path `node` names lies under an admitted root. */
function projects(node: unknown, roots: PluginCacheRootPaths): boolean {
  try {
    projectPluginCacheHostPaths(node, { roots });
    return true;
  } catch (error) {
    if (error instanceof PluginCachePathOutsideRootsError) return false;
    throw error;
  }
}

/** The scan shares publication's root projection. Never read a local fallback
 * after a missing grant, stale daemon, invalid response or transport error. */
export async function scanMarketplaceDisk(
  request: MarketplaceScanRequest,
): Promise<
  | { phase: 'discover'; sources: MarketplaceScanSource[] }
  | { phase: 'assemble'; marketplaces: MarketplaceInfo[] }
> {
  const data = resolve(getDataDir());
  const roots = publicationRoots(data);
  if (request.phase === 'assemble')
    request = {
      ...request,
      rows: request.rows.map((row) => ({
        ...row,
        claude: { ...row.claude, error: boundScanDiagnostic(row.claude.error) },
        codex: { ...row.codex, error: boundScanDiagnostic(row.codex.error) },
      })),
    };
  // The daemon cannot scan an unforwarded config directory. Keep reachable
  // providers and defer retirement whenever an identity could be hidden there.
  const excluded = unreachableClaudeConfig();
  if (excluded && namesDir(request, excluded.dir)) {
    taintPluginCopyEvidence();
    const known = request.known.filter(
      (entry) => !namesDir(entry, excluded.dir),
    );
    request =
      request.phase === 'discover'
        ? { ...request, known }
        : {
            ...request,
            known,
            rows: request.rows.map((row) =>
              namesDir(row.knownEntry, excluded.dir)
                ? {
                    ...row,
                    knownEntry: undefined,
                    claude: {
                      accepted: false,
                      error: CLAUDE_CONFIG_UNREACHABLE,
                    },
                  }
                : row,
            ),
          };
  }
  // A registration or Codex listing that names a folder outside the admitted
  // roots is left out and taints the evidence, so one marketplace can't fail
  // the whole refresh. Assembly reads every registration only as Claude
  // identity evidence; a row's own registration still crosses with the row
  // and refuses as before.
  const known = request.known.filter((entry) => projects(entry, roots));
  const listings =
    request.phase === 'discover'
      ? request.listings.filter((entry) => projects(entry, roots))
      : [];
  const omitted = [
    ...request.known
      .filter((entry) => !known.includes(entry))
      .map(({ id }) => id),
    ...(request.phase === 'discover'
      ? request.listings
          .filter((entry) => !listings.includes(entry))
          .map(({ name }) => name)
      : []),
  ];
  if (omitted.length > 0) {
    taintPluginCopyEvidence();
    request =
      request.phase === 'discover'
        ? { ...request, known, listings }
        : { ...request, known };
    reportOmittedMarketplaces(omitted);
  }
  const projected = projectPluginCacheHostPaths(request, { roots });
  const result = await daemonCatalogCacheRoute.scan(
    WorkerMarketplaceScanParamsSchema.parse({
      request: projected.document,
      roots: { data: pluginCacheRootDigest(data), ...projected.used },
    }),
  );
  if (result.tainted) taintPluginCopyEvidence();
  const admitted: Partial<
    Record<(typeof WORKER_CATALOG_CACHE_ROOTS)[number], string>
  > = {};
  for (const root of WORKER_CATALOG_CACHE_ROOTS) {
    if (result.roots[root] === undefined) continue;
    const local = roots[root];
    if (!local || pluginCacheRootDigest(local) !== result.roots[root])
      throw new Error(
        'The background service resolves a plugin folder differently. Restart the app and try again.',
      );
    admitted[root] = local;
  }
  const reply = result.reply;
  if (reply.phase === 'discover')
    return {
      phase: 'discover',
      sources: MarketplaceScanSourcesSchema.parse(
        resolvePluginCacheHostPaths(reply.sources, { roots: admitted }),
      ),
    };
  const catalog = resolvePluginCacheHostPaths(reply.catalog, {
    roots: admitted,
  });
  const decoded = decodePluginCatalog(catalog);
  if (decoded.state !== 'valid')
    throw new Error('The marketplace scan returned an invalid catalog.');
  observePluginCopyReferences(catalog, join(data, 'plugin-cache'));
  return { phase: 'assemble', marketplaces: decoded.data.marketplaces };
}

let reportedClaudeConfigDir: string | null = null;
let reportedOmittedMarketplaces = '';

function reportOmittedMarketplaces(names: readonly string[]): void {
  const key = [...names].sort().join('\n');
  if (key === reportedOmittedMarketplaces) return;
  reportedOmittedMarketplaces = key;
  logMainProcessWarn(
    'Plugin catalog: some marketplaces are in folders outside the folders the background service can write for, so they are left out.',
    { omittedMarketplaces: [...new Set(names)] },
  );
}

/**
 * Whether a host path is under the out-of-root config folder and under no
 * admitted root nested inside it (say a Codex config home under
 * `CLAUDE_CONFIG_DIR`, whose paths do cross).
 */
type UnreachableDir = (hostPath: string) => boolean;

/**
 * Whether a path-named value in `node` names an unreachable host path, read
 * the way the publication's projection reads it.
 */
function namesDir(
  node: unknown,
  dir: UnreachableDir,
  key: string | null = null,
): boolean {
  if (typeof node === 'string')
    return (
      key !== null &&
      WORKER_CATALOG_CACHE_PATH_KEY_PATTERN.test(key) &&
      pluginCacheHostPathsNamed(node).some(dir)
    );
  if (Array.isArray(node))
    return node.some((entry) => namesDir(entry, dir, key));
  return (
    isRecord(node) &&
    Object.entries(node).some(([child, entry]) => namesDir(entry, dir, child))
  );
}

/**
 * The plugin without what names `dir`: an install path under it is dropped,
 * and a Claude facet under it leaves the row to its Codex facet, rebuilt the
 * way the plugin service merges facets. Null when nothing reachable is left.
 */
function pluginWithoutDir(
  plugin: PluginInfo,
  dir: UnreachableDir,
): PluginInfo | null {
  let next = plugin;
  const status = plugin.globalInstallStatus;
  if (status) {
    const installs = { ...status };
    for (const provider of ['claude', 'codex'] as const) {
      const install = installs[provider];
      if (install && namesDir(install, dir)) {
        const kept = { ...install };
        delete kept.installPath;
        installs[provider] = kept;
      }
    }
    next = { ...plugin, globalInstallStatus: installs };
  }
  if (!namesDir(next, dir)) return next;
  const codex = next.facets.codex;
  if (!codex || namesDir(codex, dir)) return null;
  const rebuilt: PluginInfo = {
    ...next,
    name: codex.name,
    displayName: codex.displayName,
    description: codex.description ?? '',
    version: codex.version ?? '',
    author: codex.author ?? '',
    category: codex.category ?? '',
    homepage: codex.homepage ?? '',
    logoUrl: codex.logoUrl,
    sourcePath: codex.sourcePath,
    details: codex.details,
    externalSource: codex.externalSource,
    cachePath: codex.cachePath,
    cachedAt: codex.cachedAt,
    provenance: codex.provenance,
    sourceChanged: codex.sourceChanged,
    providerSupport: { claude: 'none', codex: 'native' },
    facets: { codex },
  };
  return namesDir(rebuilt, dir) ? null : rebuilt;
}

const CLAUDE_CONFIG_UNREACHABLE =
  "Claude's config folder is outside the folders the background service can write for.";

/**
 * The marketplace without what names `dir`. Its Claude side is marked
 * unavailable and its Codex plugins stay. Null when nothing reachable is
 * left.
 */
function marketplaceWithoutDir(
  marketplace: MarketplaceInfo,
  dir: UnreachableDir,
): MarketplaceInfo | null {
  if (!namesDir(marketplace, dir)) return marketplace;
  // Only the marketplace's own Claude paths make its Claude side unavailable.
  const claudeLost = namesDir({ ...marketplace, plugins: [] }, dir);
  const plugins = marketplace.plugins.flatMap((plugin) => {
    const kept = pluginWithoutDir(plugin, dir);
    return kept ? [kept] : [];
  });
  const codexStatus = marketplace.providerStatus.codex;
  // A provider that lost facets to filtering is recounted from the facets
  // kept, and one left with no plugins is no longer valid.
  const providerStatus = { ...marketplace.providerStatus };
  for (const provider of ['claude', 'codex'] as const) {
    const status = providerStatus[provider];
    const facets = (rows: PluginInfo[]): number =>
      rows.filter((plugin) => plugin.facets[provider]).length;
    const pluginCount = facets(plugins);
    if (pluginCount < facets(marketplace.plugins))
      providerStatus[provider] = {
        ...status,
        pluginCount,
        ...(pluginCount < 1 && {
          state: 'invalid',
          error: CLAUDE_CONFIG_UNREACHABLE,
        }),
      };
  }
  if (claudeLost)
    providerStatus.claude = {
      provider: 'claude',
      state: 'invalid',
      accepted: false,
      pluginCount: 0,
      lastCheckedAt: marketplace.providerStatus.claude.lastCheckedAt,
      error: CLAUDE_CONFIG_UNREACHABLE,
    };
  const next: MarketplaceInfo = {
    ...marketplace,
    installLocation: namesDir(
      { installLocation: marketplace.installLocation },
      dir,
    )
      ? (codexStatus.installLocation ??
        plugins.find((plugin) => plugin.facets.codex)?.facets.codex
          ?.installLocation ??
        '')
      : marketplace.installLocation,
    pluginCount: plugins.length,
    plugins,
    providerStatus,
    validProviders: marketplace.validProviders.filter(
      (provider) => providerStatus[provider].state === 'valid',
    ),
  };
  return next.validProviders.length === 0 || namesDir(next, dir) ? null : next;
}

function unreachableClaudeConfig(): {
  configDir: string;
  dir: UnreachableDir;
} | null {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (!configured || !isAbsolute(configured)) return null;
  const configDir = resolve(configured);
  const rootPaths = Object.values(
    publicationRoots(resolve(getDataDir())),
  ).filter((root): root is string => !!root);
  if (rootPaths.some((root) => isPathInside(root, configDir))) return null;
  const nested = rootPaths.filter((root) => isPathInside(configDir, root));
  const dir: UnreachableDir = (hostPath) =>
    isPathInside(configDir, hostPath) &&
    !nested.some((root) => isPathInside(root, hostPath));
  return { configDir, dir };
}

/**
 * A `CLAUDE_CONFIG_DIR` outside every admitted root can't cross to the
 * daemon, and its paths are never sent raw. Rather than refuse the whole
 * catalog, leave that folder out: what names it is dropped, Codex content of
 * the same marketplaces stays. Any other host path under no admitted root is
 * still refused by the projection.
 */
function withoutUnreachableClaudeConfig(cache: PluginsCache): PluginsCache {
  const excluded = unreachableClaudeConfig();
  if (!excluded) return cache;
  const { configDir, dir } = excluded;
  if (!namesDir(cache, dir)) return cache;
  const marketplaces = cache.marketplaces.flatMap((marketplace) => {
    const kept = marketplaceWithoutDir(marketplace, dir);
    return kept ? [kept] : [];
  });
  if (reportedClaudeConfigDir !== configDir) {
    reportedClaudeConfigDir = configDir;
    logMainProcessWarn(
      'Plugin catalog: CLAUDE_CONFIG_DIR is outside the folders the background service can write for, so its Claude plugins are left out of the saved catalog.',
      {
        omittedMarketplaces: cache.marketplaces
          .filter(
            (marketplace) =>
              !marketplaces.some((kept) => kept.id === marketplace.id),
          )
          .map((marketplace) => marketplace.id),
      },
    );
  }
  return { ...cache, marketplaces };
}

/** Make documents portable; a host path under no admitted root is refused here. */
function projectForDaemon(
  sent: readonly Sent[],
  root: string,
): { documents: unknown[]; digests: WorkerCatalogCacheRootDigests } {
  const roots = publicationRoots(root);
  const digests: WorkerCatalogCacheRootDigests = {
    data: pluginCacheRootDigest(root),
  };
  const documents = sent.map(({ data }) => {
    const projected = projectPluginCacheHostPaths(data, { roots });
    Object.assign(digests, projected.used);
    return projected.document;
  });
  return { documents, digests };
}

type Sent = {
  readonly document: CatalogPublicationOutcome['document'];
  readonly data: PluginsCache | PluginCacheIndex;
};

/**
 * Publish through the daemon, the documents' single writer (CAN-9911 T03),
 * and record its outcomes the way the in-process writer did. `sent` is in
 * install order; its normalized documents are what the daemon commits.
 */
async function publishThroughDaemon(
  observation: CatalogObservation,
  allowLegacy: boolean,
  sent: readonly Sent[],
  send: (
    documents: readonly unknown[],
    roots: WorkerCatalogCacheRootDigests,
    guard: () => void,
  ) => Promise<CatalogCacheSettlement>,
): Promise<void> {
  const scope = publication.getStore();
  if (!scope?.active)
    throw new Error('Plugin publication requires an active store slot.');
  const root = resolve(getDataDir());
  const record = (
    document: Sent['document'],
    state: CatalogPublicationOutcome['state'],
  ): void => {
    const data = sent.find((entry) => entry.document === document)?.data;
    scope.outcomes.push({
      document,
      state,
      ...(state === 'durable' && data && { committed: structuredClone(data) }),
      ...(state === 'installed_uncertain' &&
        data && { installedCandidate: structuredClone(data) }),
    });
    if (state !== 'not_installed') advanceGeneration(scope.root);
  };
  const first = sent[0]?.document ?? 'plugins_cache';
  let settlement: CatalogCacheSettlement;
  try {
    assertPluginCatalogAdmission();
    assertPluginCatalogHealth(allowLegacy);
    assertPluginCatalogObservation(observation);
    if (scope.root !== observation.root || root !== scope.root)
      throw new Error('Plugin catalog root changed.');
    const { documents, digests } = projectForDaemon(sent, root);
    for (const { document, data } of sent)
      if (document === 'plugins_cache')
        // Observe before the send: an uncertain install may still expose it.
        observePluginCopyReferences(data, join(root, 'plugin-cache'));
    // Checked again once the session is ready, just before the send.
    settlement = await send(documents, digests, () =>
      assertPluginCatalogObservation(observation),
    );
  } catch (error) {
    record(first, 'not_installed');
    throw error;
  }
  if (settlement.kind === 'published') {
    // The in-process writer re-checked the observation just before each
    // install. A provider effect that lands during the round trip still
    // voids it: the documents are installed, but the caller rescans, as it
    // did when that writer refused.
    const raced = !isPluginCatalogObservationCurrent(observation);
    daemonToken = settlement.result.token;
    for (const outcome of settlement.result.outcomes)
      record(outcome.document, outcome.state);
    if (raced)
      throw new Error(
        'Plugin catalog changed during discovery. Retry with a fresh scan.',
      );
    return;
  }
  if (settlement.kind === 'not_sent') {
    record(first, 'not_installed');
    if (settlement.outage !== undefined)
      throw new CatalogPublicationOutageError(
        settlement.message,
        settlement.outage,
      );
    throw new Error(settlement.message);
  }
  if (settlement.kind === 'outcome_unknown') {
    // Either document may have landed. Keep the old token, so the next
    // publication meets a stale refusal and rescans; with none yet, send one
    // no daemon accepts, so that publication learns the current token first.
    daemonToken ??= UNOBSERVED_TOKEN;
    for (const { document } of sent) record(document, 'installed_uncertain');
    throw new CatalogPublicationUncertainError(settlement.message, first);
  }
  if (settlement.token) daemonToken = settlement.token;
  for (const outcome of settlement.outcomes)
    record(outcome.document, outcome.state);
  if (settlement.outcomes.length === 0) record(first, 'not_installed');
  const { payload } = settlement;
  if (payload.code === WORKER_CATALOG_CACHE_CODES.stale) {
    // A foreign publication: void every observation taken before it.
    advanceGeneration(scope.root);
    onChange();
    throw new Error(
      'Plugin catalog changed during discovery. Retry with a fresh scan.',
    );
  }
  if (payload.code === WORKER_CATALOG_CACHE_CODES.outcomeUnknown)
    throw new CatalogPublicationUncertainError(
      payload.message,
      settlement.outcomes.find(
        (outcome) => outcome.state === 'installed_uncertain',
      )?.document ?? first,
    );
  if (
    settlement.outcomes.length === 0 &&
    payload.kind === 'not_found' &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  )
    throw new CatalogPublicationOutageError(payload.message, 'lease_lapsed');
  throw new Error(payload.message);
}

/**
 * After a write the daemon ran itself (CAN-9911 S1-S4, P1: the plugin write
 * route's sends), learn the token its store now holds, so main's next
 * publication isn't refused as stale. In the store slot, so no publication
 * reply lands between and leaves an older token. Generation advances after
 * the read: the write changed the catalog, so every observation taken before
 * the token is void, as after a stale refusal. Never throws; an unread token
 * stays as it was, and the next publication learns it from the refusal.
 */
export function syncDaemonCatalogToken(): Promise<void> {
  return updatePluginCatalog(async () => {
    const token = await daemonCatalogCacheRoute.token();
    advanceGeneration(resolve(getDataDir()));
    if (token) daemonToken = token;
  }).catch(() => undefined);
}

export function publishPluginCatalog(
  cache: PluginsCache,
  options?: {
    allowLegacy?: boolean;
    advanceProviderStamp?: boolean;
    observation?: CatalogObservation;
  },
): Promise<PluginsCache> {
  const observation = options?.observation ?? observePluginCatalog();
  return updatePluginCatalog(async () => {
    const outgoing = withoutUnreachableClaudeConfig(
      normalizePluginCatalog(cache, options?.advanceProviderStamp),
    );
    const allowLegacy = options?.allowLegacy === true;
    await publishThroughDaemon(
      observation,
      allowLegacy,
      [{ document: 'plugins_cache', data: outgoing }],
      ([catalog], roots, guard) =>
        daemonCatalogCacheRoute.publish(
          {
            catalog: WorkerCatalogCacheCatalogSchema.parse(catalog),
            ...(options?.advanceProviderStamp === true && {
              advanceProviderStamp: true,
            }),
            ...(allowLegacy && { allowLegacy: true }),
            expected: daemonToken,
            roots,
          },
          guard,
        ),
    );
    return outgoing;
  });
}

/**
 * Validate both first. A failed or uncertain first install never attempts
 * the second. As the in-process writer did, the catalog is published only
 * while the observation, advanced by this index install alone, is current.
 */
export function publishPluginCachePair(
  index: PluginCacheIndex,
  cache?: PluginsCache,
  observation = observePluginCatalog(),
): Promise<{
  index: PluginCacheIndex;
  catalog?: PluginsCache;
  outcomes: readonly CatalogPublicationOutcome[];
}> {
  return updatePluginCatalog(async () => {
    const normalizedIndex = normalizePluginCacheIndex(index);
    const catalog = cache
      ? withoutUnreachableClaudeConfig(normalizePluginCatalog(cache))
      : undefined;
    const catalogSent: Sent[] = catalog
      ? [{ document: 'plugins_cache', data: catalog }]
      : [];
    // Refuse an unpublishable catalog before the index lands: its host
    // paths, its wire schema, and (with the index) its root attestations.
    const preflight = projectForDaemon(catalogSent, observation.root);
    for (const document of preflight.documents)
      WorkerCatalogCacheCatalogSchema.parse(document);
    await publishThroughDaemon(
      observation,
      false,
      [{ document: 'plugin_cache_index', data: normalizedIndex }],
      ([portableIndex], roots, guard) =>
        daemonCatalogCacheRoute.publishPair(
          {
            index: WorkerCatalogCacheIndexSchema.parse(portableIndex),
            expected: daemonToken,
            roots: { ...preflight.digests, ...roots },
          },
          guard,
        ),
    );
    if (catalog) {
      // Accept our index publication, not an intervening invalidation.
      const afterIndex = {
        root: observation.root,
        generation: observation.generation + 1,
      };
      await publishThroughDaemon(
        afterIndex,
        false,
        catalogSent,
        ([portableCatalog], roots, guard) =>
          daemonCatalogCacheRoute.publish(
            {
              catalog: WorkerCatalogCacheCatalogSchema.parse(portableCatalog),
              expected: daemonToken,
              roots,
            },
            guard,
          ),
      );
    }
    return {
      index: normalizedIndex,
      ...(catalog ? { catalog } : {}),
      outcomes: [...(publication.getStore()?.outcomes ?? [])],
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readLocalPluginsCacheMarketplaces(
  dataRoot: string,
): Promise<unknown[] | null> {
  try {
    const raw = await readFile(join(dataRoot, 'plugins-cache.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.version === 2 &&
      Array.isArray(parsed.marketplaces)
    ) {
      return Array.from<unknown>(parsed.marketplaces);
    }
  } catch {
    // Missing or unreadable local file.
  }
  return null;
}

/** The component list the daemon left out of a row too large for its reply. */
function omittedDetails(
  portable: Record<string, unknown>,
  local: Record<string, unknown> | null | undefined,
): { details?: unknown } {
  return portable.details === undefined && local?.details !== undefined
    ? { details: local.details }
    : {};
}

/**
 * Trusted host projection: re-attaches local filesystem path fields
 * (`installLocation`, `marketplacePath`, `cachePath`, `installPath`, and
 * stripped absolute `sourcePath` values) and component lists the daemon left
 * out (`details`) from `${dataRoot}/plugins-cache.json` onto a portable cache
 * received from the daemon so `decodePluginCatalog` and desktop consumers
 * receive the local paths without placing host paths in the portable protocol
 * DTO.
 */
export async function hydrateLocalPluginsCachePaths(
  dataRoot: string,
  portableCache: unknown,
): Promise<unknown> {
  if (!isRecord(portableCache) || !Array.isArray(portableCache.marketplaces)) {
    return portableCache;
  }
  const localByMarketplaceId = new Map<string, Record<string, unknown>>();
  const localMarketplaces = await readLocalPluginsCacheMarketplaces(dataRoot);
  if (localMarketplaces !== null) {
    for (const mkt of localMarketplaces) {
      if (isRecord(mkt) && typeof mkt.id === 'string') {
        localByMarketplaceId.set(mkt.id, mkt);
      }
    }
  }

  const hydratedMarketplaces = portableCache.marketplaces.map(
    (mkt: unknown): unknown => {
      if (!isRecord(mkt) || typeof mkt.id !== 'string') return mkt;
      const localMkt = localByMarketplaceId.get(mkt.id);
      const localInstallLocation =
        typeof localMkt?.installLocation === 'string'
          ? localMkt.installLocation
          : '';
      const nextMkt: Record<string, unknown> = {
        ...mkt,
        installLocation: localInstallLocation,
        ...(typeof localMkt?.marketplacePath === 'string'
          ? { marketplacePath: localMkt.marketplacePath }
          : {}),
      };
      if (isRecord(mkt.providerStatus)) {
        const localProviderStatus = isRecord(localMkt?.providerStatus)
          ? localMkt.providerStatus
          : null;
        const nextProviderStatus: Record<string, unknown> = {
          ...mkt.providerStatus,
        };
        for (const providerKey of ['claude', 'codex'] as const) {
          const status = nextProviderStatus[providerKey];
          const localStatus =
            localProviderStatus && isRecord(localProviderStatus[providerKey])
              ? localProviderStatus[providerKey]
              : null;
          if (isRecord(status)) {
            nextProviderStatus[providerKey] = {
              ...status,
              ...(typeof localStatus?.installLocation === 'string'
                ? { installLocation: localStatus.installLocation }
                : {}),
              ...(typeof localStatus?.marketplacePath === 'string'
                ? { marketplacePath: localStatus.marketplacePath }
                : {}),
            };
          }
        }
        nextMkt.providerStatus = nextProviderStatus;
      }
      if (Array.isArray(mkt.plugins)) {
        const localPluginsByName = new Map<string, Record<string, unknown>>();
        if (Array.isArray(localMkt?.plugins)) {
          for (const entry of localMkt.plugins) {
            if (isRecord(entry) && typeof entry.name === 'string') {
              localPluginsByName.set(entry.name, entry);
            }
          }
        }
        nextMkt.plugins = mkt.plugins.map((plugin: unknown): unknown => {
          if (!isRecord(plugin) || typeof plugin.name !== 'string')
            return plugin;
          const localPlugin = localPluginsByName.get(plugin.name);
          const nextPlugin: Record<string, unknown> = {
            ...plugin,
            ...(typeof plugin.sourcePath === 'string' && plugin.sourcePath
              ? {}
              : typeof localPlugin?.sourcePath === 'string'
                ? { sourcePath: localPlugin.sourcePath }
                : {}),
            ...(typeof localPlugin?.cachePath === 'string'
              ? { cachePath: localPlugin.cachePath }
              : {}),
            ...(typeof localPlugin?.installPath === 'string'
              ? { installPath: localPlugin.installPath }
              : {}),
            ...omittedDetails(plugin, localPlugin),
          };
          if (isRecord(plugin.globalInstallStatus)) {
            const localInstallStatus = isRecord(
              localPlugin?.globalInstallStatus,
            )
              ? localPlugin.globalInstallStatus
              : null;
            const nextInstallStatus: Record<string, unknown> = {
              ...plugin.globalInstallStatus,
            };
            for (const provider of ['claude', 'codex'] as const) {
              const status = nextInstallStatus[provider];
              const localStatus =
                localInstallStatus && isRecord(localInstallStatus[provider])
                  ? localInstallStatus[provider]
                  : null;
              if (isRecord(status)) {
                const nextStatus: Record<string, unknown> = { ...status };
                delete nextStatus.installPath;
                if (typeof localStatus?.installPath === 'string') {
                  nextStatus.installPath = localStatus.installPath;
                }
                nextInstallStatus[provider] = nextStatus;
              }
            }
            nextPlugin.globalInstallStatus = nextInstallStatus;
          }
          if (isRecord(plugin.facets)) {
            const localFacets = isRecord(localPlugin?.facets)
              ? localPlugin.facets
              : null;
            const nextFacets: Record<string, unknown> = { ...plugin.facets };
            for (const facetKey of [
              'claude',
              'codex',
              'codexCompatibility',
            ] as const) {
              const facet = nextFacets[facetKey];
              const localFacet =
                localFacets && isRecord(localFacets[facetKey])
                  ? localFacets[facetKey]
                  : null;
              if (isRecord(facet)) {
                nextFacets[facetKey] = {
                  ...facet,
                  installLocation:
                    typeof localFacet?.installLocation === 'string'
                      ? localFacet.installLocation
                      : localInstallLocation,
                  sourcePath:
                    typeof facet.sourcePath === 'string' && facet.sourcePath
                      ? facet.sourcePath
                      : typeof localFacet?.sourcePath === 'string'
                        ? localFacet.sourcePath
                        : '',
                  ...(typeof localFacet?.marketplacePath === 'string'
                    ? { marketplacePath: localFacet.marketplacePath }
                    : {}),
                  ...(typeof localFacet?.cachePath === 'string'
                    ? { cachePath: localFacet.cachePath }
                    : {}),
                  ...(typeof localFacet?.installPath === 'string'
                    ? { installPath: localFacet.installPath }
                    : {}),
                  ...omittedDetails(facet, localFacet),
                };
              }
            }
            nextPlugin.facets = nextFacets;
          }
          return nextPlugin;
        });
      }
      return nextMkt;
    },
  );

  return { ...portableCache, marketplaces: hydratedMarketplaces };
}

/** Hydrates local cache paths from `${dataRoot}/plugins-cache.json` and decodes a valid `PluginsCache`. */
export async function decodeHydratedPluginsCache(
  dataRoot: string,
  portableCache: unknown,
): Promise<PluginsCache | null> {
  const decoded = decodePluginCatalog(
    await hydrateLocalPluginsCachePaths(dataRoot, portableCache),
  );
  return decoded.state === 'valid' ? decoded.data : null;
}

function toPortableRelativeDir(root: string, candidate: string): string | null {
  if (!isPathInside(root, candidate)) return null;
  const rel = relative(root, candidate);
  if (!rel || rel === '.') return '';
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  return sep === '/' ? rel : rel.split(sep).join('/');
}

/**
 * Trusted host projection: maps desktop IPC's host-local `(installLocation,
 * pluginSourcePath)` onto a portable {@link CatalogPluginComponentTarget} so no
 * host path crosses the daemon protocol boundary. Returns `null` when the
 * location is unregistered, desktop-only (such as bundled plugins), or attempts
 * a cross-root jump, letting the caller fall back to the in-process check.
 */
export async function projectComponentReadTarget(
  dataRoot: string,
  installLocation: string,
  pluginSourcePath: string,
): Promise<CatalogPluginComponentTarget | null> {
  const resolvedLocation = resolve(installLocation);
  const pluginDir = isAbsolute(pluginSourcePath)
    ? resolve(pluginSourcePath)
    : resolve(resolvedLocation, pluginSourcePath);
  if (!isPathInside(resolvedLocation, pluginDir)) {
    return null;
  }

  const cacheRoot = resolve(dataRoot, 'plugin-cache');
  if (isPathInside(cacheRoot, resolvedLocation)) {
    const relativePluginDir = toPortableRelativeDir(cacheRoot, pluginDir);
    if (relativePluginDir !== null) {
      return { kind: 'plugin-cache', relativePluginDir };
    }
  }

  const marketplaces = await readLocalPluginsCacheMarketplaces(dataRoot);
  if (marketplaces === null) return null;

  for (const marketplace of marketplaces) {
    if (!isRecord(marketplace) || typeof marketplace.id !== 'string') continue;
    const validProviders = Array.isArray(marketplace.validProviders)
      ? marketplace.validProviders
      : [];
    if (
      typeof marketplace.installLocation === 'string' &&
      marketplace.installLocation &&
      validProviders.length > 0
    ) {
      const root = resolve(marketplace.installLocation);
      if (isPathInside(root, resolvedLocation)) {
        const relativePluginDir = toPortableRelativeDir(root, pluginDir);
        if (relativePluginDir !== null) {
          return {
            kind: 'marketplace',
            marketplaceId: marketplace.id,
            provider: 'primary',
            relativePluginDir,
          };
        }
      }
    }
    if (isRecord(marketplace.providerStatus)) {
      for (const provider of ['claude', 'codex'] as const) {
        const status = marketplace.providerStatus[provider];
        if (
          isRecord(status) &&
          status.state === 'valid' &&
          typeof status.installLocation === 'string' &&
          status.installLocation
        ) {
          const root = resolve(status.installLocation);
          if (isPathInside(root, resolvedLocation)) {
            const relativePluginDir = toPortableRelativeDir(root, pluginDir);
            if (relativePluginDir !== null) {
              return {
                kind: 'marketplace',
                marketplaceId: marketplace.id,
                provider,
                relativePluginDir,
              };
            }
          }
        }
      }
    }
    if (!Array.isArray(marketplace.plugins)) continue;
    for (const plugin of marketplace.plugins) {
      if (
        !isRecord(plugin) ||
        typeof plugin.name !== 'string' ||
        !isRecord(plugin.facets)
      ) {
        continue;
      }
      for (const facetKey of [
        'claude',
        'codex',
        'codexCompatibility',
      ] as const) {
        const facet = plugin.facets[facetKey];
        if (!isRecord(facet)) continue;
        const facetCandidates: {
          readonly rootField: 'installLocation' | 'cachePath' | 'sourcePath';
          readonly rootPath: string;
        }[] = [];
        if (
          typeof facet.installLocation === 'string' &&
          facet.installLocation
        ) {
          facetCandidates.push({
            rootField: 'installLocation',
            rootPath: resolve(facet.installLocation),
          });
        }
        if (typeof facet.cachePath === 'string' && facet.cachePath) {
          facetCandidates.push({
            rootField: 'cachePath',
            rootPath: resolve(facet.cachePath),
          });
        }
        if (typeof facet.sourcePath === 'string' && facet.sourcePath) {
          if (isAbsolute(facet.sourcePath)) {
            facetCandidates.push({
              rootField: 'sourcePath',
              rootPath: normalize(facet.sourcePath),
            });
          } else {
            const base =
              typeof facet.installLocation === 'string' && facet.installLocation
                ? facet.installLocation
                : typeof marketplace.installLocation === 'string' &&
                    marketplace.installLocation
                  ? marketplace.installLocation
                  : null;
            if (base) {
              const resolved = resolve(base, facet.sourcePath);
              if (isPathInside(base, resolved)) {
                facetCandidates.push({
                  rootField: 'sourcePath',
                  rootPath: resolved,
                });
              }
            }
          }
        }
        for (const candidate of facetCandidates) {
          if (!isPathInside(candidate.rootPath, resolvedLocation)) continue;
          const relativePluginDir = toPortableRelativeDir(
            candidate.rootPath,
            pluginDir,
          );
          if (relativePluginDir !== null) {
            return {
              kind: 'plugin-facet',
              marketplaceId: marketplace.id,
              pluginName: plugin.name,
              facet: facetKey,
              rootField: candidate.rootField,
              relativePluginDir,
            };
          }
        }
      }
    }
  }
  return null;
}
