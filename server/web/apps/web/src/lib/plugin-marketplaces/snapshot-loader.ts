import {
  boundedDisplayText,
  EMPTY_LISTING_METADATA,
  type MarketplaceListingMetadata,
} from './listing-metadata';
import { loggerFor } from '@/lib/logger';
import { createHash } from 'node:crypto';
import {
  CANOPY_COMPATIBILITY_VERSION,
  PLUGIN_HARNESSES,
} from '@canopy/plugin-interop';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';
import type { CapabilityBlobWrite } from '@/lib/curated-plugins/admin/plugin-tree-materialization';
import {
  fetchGitHubRepositorySnapshot,
  inspectGitHubSubtree,
  isImportableRegularFile,
  readGitHubSubtree,
  type GitHubRepositorySnapshot,
  type GitHubSubtreePreflight,
  type GitHubSubtreeFilter,
  type MarketplaceFetch,
} from './github-source';
import {
  parseMarketplaceManifest,
  type ParsedMarketplaceManifest,
  type ParsedMarketplacePlugin,
} from './marketplace-manifest';
import {
  buildMarketplacePluginArtifacts,
  resolveMarketplacePluginManifest,
  marketplacePluginSubtreeFilter,
} from './plugin-tree';
import { fetchPublicHttpsText } from './public-https-fetch';
import {
  marketplaceSourceLabel,
  isValidMarketplacePluginAllowlist,
  isValidMarketplaceSkillSelector,
  parseMarketplaceSourceSpec,
  type GitHubMarketplaceSourceSpec,
  type MarketplaceSourceSpec,
} from './source-spec';
import {
  auditStagedMarketplacePlugins,
  type MarketplaceAuditRequest,
  type StagedMarketplaceAudit,
} from './snapshot-audits';
import { isMarketplaceTransportError } from './errors';
import { truncateUnicode } from './text-bounds';
import {
  agentSkillSubtreeFilter,
  detectAgentSkills,
  projectAgentSkillFiles,
  synthesizeAgentSkillsMarketplace,
} from './agent-skills';

export const MARKETPLACE_MAX_MATERIALIZED_FILES = 4096;
export const MARKETPLACE_MAX_MATERIALIZED_BYTES = 64 * 1024 * 1024;
export const MARKETPLACE_MANIFEST_MAX_BYTES = 1024 * 1024;
export const MARKETPLACE_MAX_PLUGINS = 512;
export const MARKETPLACE_MAX_EXTERNAL_REPOSITORIES = 12;
export const MARKETPLACE_MAX_GITHUB_REQUESTS = 56;
export const MARKETPLACE_SNAPSHOT_TIMEOUT_MS = 30_000;

export interface StagedMarketplacePlugin extends MarketplaceListingMetadata {
  harnessCompatibility?: HarnessCompatibility;
  /** Refresh diagnostics, never persisted or serialized as plugin metadata. */
  harnessCompatibilityError?: 'classification_failed';
  /** Database-only carry-through for unchanged upload/removal rows. Never served. */
  retainedHarnessCompatibility?: unknown;
  pluginKey: string;
  name: string;
  description: string;
  version: string | null;
  author: Readonly<Record<string, unknown>> | null;
  categories: string[];
  contentHash: string | null;
  capabilityMaterializerVersion: number | null;
  memberInventory: unknown | null;
  claudeTreeManifest: unknown | null;
  codexProjectionManifest: unknown | null;
  skillAudit: unknown | null;
  hasSkills: boolean;
  hasCommands: boolean;
  hasAgents: boolean;
  mcpOnly: boolean;
  hooksStripped: boolean;
  syncError: string | null;
  /** GitHub tree URL of the plugin root at the exact ingested commit. */
  sourceUrl: string | null;
  /** Plugin manifest `license` string, verbatim and bounded; null when absent. */
  license: string | null;
  /**
   * The desktop's local marketplace an uploaded plugin came from (CAN-6176
   * D13); absent or null for a synced plugin.
   */
  desktopSource?: { id: string; label: string } | null;
}

export interface MarketplaceSnapshot {
  revision: string;
  displayName: string;
  plugins: StagedMarketplacePlugin[];
  blobs: readonly CapabilityBlobWrite[];
}

export interface MarketplaceSnapshotDependencies {
  githubFetch?: MarketplaceFetch;
  publicUrlFetch?: typeof fetchPublicHttpsText;
  audit?: (
    source: string,
    skillNames: readonly string[],
    signal: AbortSignal,
  ) => Promise<unknown>;
  snapshotTimeoutMs?: number;
}

export class MarketplaceSnapshotTimeoutError extends Error {
  constructor() {
    super('Marketplace snapshot deadline exceeded');
    this.name = 'MarketplaceSnapshotTimeoutError';
  }
}

function assertSnapshotActive(signal: AbortSignal): void {
  if (signal.aborted) throw new MarketplaceSnapshotTimeoutError();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStoredMarketplaceSourceSpec(
  value: unknown,
): MarketplaceSourceSpec {
  if (!isRecord(value) || typeof value.type !== 'string') {
    throw new Error('Stored marketplace source spec is invalid');
  }
  if (
    value.type === 'github' &&
    typeof value.owner === 'string' &&
    typeof value.repo === 'string' &&
    (value.ref === undefined || typeof value.ref === 'string') &&
    (value.skill === undefined ||
      isValidMarketplaceSkillSelector(value.skill)) &&
    (value.plugins === undefined ||
      isValidMarketplacePluginAllowlist(value.plugins))
  ) {
    const parsed = parseMarketplaceSourceSpec(
      `${value.owner}/${value.repo}${typeof value.ref === 'string' ? `@${value.ref}` : ''}`,
    );
    return {
      ...parsed,
      ...(typeof value.skill === 'string'
        ? { skill: value.skill.toLowerCase() }
        : {}),
      ...(Array.isArray(value.plugins) ? { plugins: [...value.plugins] } : {}),
    };
  }
  if (value.type === 'url' && typeof value.url === 'string') {
    return parseMarketplaceSourceSpec(value.url);
  }
  throw new Error('Stored marketplace source spec is invalid');
}

function errorPlugin(
  plugin: ParsedMarketplacePlugin,
  error: unknown,
): StagedMarketplacePlugin {
  return {
    ...EMPTY_LISTING_METADATA,
    pluginKey: plugin.key,
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    author: plugin.author,
    categories: plugin.categories,
    contentHash: null,
    capabilityMaterializerVersion: null,
    memberInventory: null,
    claudeTreeManifest: null,
    codexProjectionManifest: null,
    skillAudit: null,
    hasSkills: false,
    hasCommands: false,
    hasAgents: false,
    mcpOnly: false,
    hooksStripped: false,
    syncError: error instanceof Error ? error.message : String(error),
    sourceUrl: null,
    license: null,
  };
}

const MARKETPLACE_LICENSE_MAX_CHARS = 128;
/** Matches `marketplace_plugins.source_url VARCHAR(2048)`. */
const MARKETPLACE_SOURCE_URL_MAX_CHARS = 2048;

/**
 * Browse URL for a plugin root pinned to the commit the ingest actually read.
 * Null when the encoded URL would not fit its column: a plugin root may be up
 * to 512 characters of non-ASCII, and display-only provenance must never fail
 * a sync.
 */
export function githubTreeUrl(
  source: GitHubMarketplaceSourceSpec,
  revision: string,
  root: string,
): string | null {
  const path =
    root === '.' ? '' : `/${root.split('/').map(encodeURIComponent).join('/')}`;
  const url = `https://github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/tree/${revision}${path}`;
  return url.length <= MARKETPLACE_SOURCE_URL_MAX_CHARS ? url : null;
}

function manifestLicense(
  manifest: Readonly<Record<string, unknown>> | undefined,
): string | null {
  const license = manifest?.license;
  if (typeof license !== 'string') return null;
  const trimmed = license.trim();
  return trimmed.length > 0 && trimmed.length <= MARKETPLACE_LICENSE_MAX_CHARS
    ? trimmed
    : null;
}

/**
 * Keep only the allowlisted plugins, in manifest order, before any plugin
 * source is resolved so skipped plugins cost no GitHub requests or budget. A
 * listed key the manifest no longer carries is an error: a seeded set must
 * shrink deliberately, never because upstream renamed something.
 */
function selectAllowlistedPlugins(
  manifest: ParsedMarketplaceManifest,
  allowlist: readonly string[],
  sourceLabel: string,
): ParsedMarketplaceManifest {
  const present = new Set(
    manifest.plugins.map((plugin) => plugin.key.toLowerCase()),
  );
  const missing = allowlist.filter((key) => !present.has(key.toLowerCase()));
  if (missing.length > 0) {
    const quoted = missing.map((key) => `"${key}"`).join(', ');
    throw new Error(
      missing.length === 1
        ? `Allowlisted plugin ${quoted} was not found in ${sourceLabel}`
        : `Allowlisted plugins ${quoted} were not found in ${sourceLabel}`,
    );
  }
  const wanted = new Set(allowlist.map((key) => key.toLowerCase()));
  return {
    ...manifest,
    plugins: manifest.plugins.filter((plugin) =>
      wanted.has(plugin.key.toLowerCase()),
    ),
  };
}

function materializedTreeBytes(entries: readonly { size: number }[]): number {
  let total = 0;
  for (const entry of entries) total += entry.size;
  return total;
}

function sourceWithRevision(
  source: GitHubMarketplaceSourceSpec,
  revision: string | undefined,
): GitHubMarketplaceSourceSpec {
  return {
    type: 'github',
    owner: source.owner,
    repo: source.repo,
    ...(revision === undefined
      ? source.ref === undefined
        ? {}
        : { ref: source.ref }
      : { ref: revision }),
  };
}

interface ResolvedPluginSource {
  snapshot: GitHubRepositorySnapshot;
  root: string;
  /**
   * Bare `owner/repo` for the advisory skill audit. The audit service indexes
   * repositories, not commits: a pinned `owner/repo@<sha>` gets empty
   * per-skill objects back, which reads as "unknown" for every skill.
   */
  auditSource: string;
  /** External plugin commit; relative plugins are already bound by the root. */
  resolvedRevision: string | null;
  sourceUrl: string | null;
}

class MarketplaceAggregateCapError extends Error {
  constructor() {
    super('Marketplace aggregate materialization cap exceeded');
    this.name = 'MarketplaceAggregateCapError';
  }
}

class MarketplaceExternalRepositoryCapError extends Error {
  constructor() {
    super(
      `Marketplace external repository limit exceeded (${String(MARKETPLACE_MAX_EXTERNAL_REPOSITORIES)})`,
    );
    this.name = 'MarketplaceExternalRepositoryCapError';
  }
}

async function resolvePluginSource(
  plugin: ParsedMarketplacePlugin,
  marketplaceRepository: GitHubRepositorySnapshot | null,
  fetchImpl: MarketplaceFetch,
  cache: Map<string, Promise<GitHubRepositorySnapshot>>,
): Promise<ResolvedPluginSource> {
  if (plugin.source.type === 'unsupported') {
    throw new Error(
      `Plugin source type "${plugin.source.sourceType}" is not supported in cloud v1`,
    );
  }
  if (plugin.source.type === 'relative') {
    if (marketplaceRepository === null) {
      throw new Error(
        'Relative plugin sources require a GitHub-backed marketplace',
      );
    }
    const root = plugin.source.path;
    return {
      snapshot: marketplaceRepository,
      root,
      auditSource: `${marketplaceRepository.source.owner}/${marketplaceRepository.source.repo}`,
      resolvedRevision: null,
      sourceUrl: githubTreeUrl(
        marketplaceRepository.source,
        marketplaceRepository.revision,
        root,
      ),
    };
  }
  const parsed = parseMarketplaceSourceSpec(plugin.source.source);
  if (parsed.type !== 'github') {
    throw new Error('Plugin GitHub source must identify a GitHub repository');
  }
  const source = sourceWithRevision(parsed, plugin.source.ref);
  const cacheKey = JSON.stringify(source);
  let snapshotPromise = cache.get(cacheKey);
  if (snapshotPromise === undefined) {
    if (cache.size >= MARKETPLACE_MAX_EXTERNAL_REPOSITORIES) {
      throw new MarketplaceExternalRepositoryCapError();
    }
    snapshotPromise = fetchGitHubRepositorySnapshot(source, fetchImpl);
    cache.set(cacheKey, snapshotPromise);
  }
  const snapshot = await snapshotPromise;
  return {
    snapshot,
    root: '.',
    auditSource: `${source.owner}/${source.repo}`,
    resolvedRevision: snapshot.revision,
    sourceUrl: githubTreeUrl(source, snapshot.revision, '.'),
  };
}

interface AggregateBudget {
  remainingFiles: number;
  remainingBytes: number;
}

async function buildStagedPlugin(
  plugin: ParsedMarketplacePlugin,
  marketplaceRepository: GitHubRepositorySnapshot | null,
  dependencies: MarketplaceSnapshotDependencies,
  cache: Map<string, Promise<GitHubRepositorySnapshot>>,
  budget: AggregateBudget,
  signal: AbortSignal,
): Promise<{
  row: StagedMarketplacePlugin;
  blobs: readonly CapabilityBlobWrite[];
  materializedFiles: number;
  materializedBytes: number;
  sourceFiles: number;
  sourceBytes: number;
  resolvedRevision: string | null;
  aggregateCapExceeded: boolean;
  auditRequest?: MarketplaceAuditRequest;
}> {
  if (plugin.validationError !== null) {
    return {
      row: errorPlugin(plugin, new Error(plugin.validationError)),
      blobs: [],
      materializedFiles: 0,
      materializedBytes: 0,
      sourceFiles: 0,
      sourceBytes: 0,
      resolvedRevision: null,
      aggregateCapExceeded: false,
    };
  }
  let resolvedRevision: string | null = null;
  let sourceFiles = 0;
  let sourceBytes = 0;
  try {
    assertSnapshotActive(signal);
    const resolved = await resolvePluginSource(
      plugin,
      marketplaceRepository,
      dependencies.githubFetch ?? fetch,
      cache,
    );
    resolvedRevision = resolved.resolvedRevision;
    let resolvedManifest: Readonly<Record<string, unknown>> | undefined;
    let filter: GitHubSubtreeFilter | undefined =
      agentSkillSubtreeFilter(plugin);
    if (plugin.agentSkillDirectory === undefined) {
      const manifestPath =
        plugin.format === 'codex'
          ? '.codex-plugin/plugin.json'
          : '.claude-plugin/plugin.json';
      const repositoryManifestPath =
        resolved.root === '.'
          ? manifestPath
          : `${resolved.root}/${manifestPath}`;
      const manifestFiles = new Map<string, Buffer>();
      const manifestEntry = resolved.snapshot.entries.find(
        (entry) =>
          isImportableRegularFile(entry) &&
          entry.path === repositoryManifestPath,
      );
      if (manifestEntry !== undefined) {
        // The manifest itself is an unavoidable lower bound. Do not download
        // another repository once the running marketplace budget is exhausted.
        if (
          budget.remainingFiles < 1 ||
          (manifestEntry.size ?? 0) > budget.remainingBytes
        ) {
          throw new MarketplaceAggregateCapError();
        }
        manifestFiles.set(
          manifestPath,
          await resolved.snapshot.readFile(repositoryManifestPath),
        );
      }
      resolvedManifest = resolveMarketplacePluginManifest({
        pluginKey: plugin.key,
        categories: plugin.categories,
        fallbackDescription: plugin.description,
        fallbackVersion: plugin.version,
        fallbackAuthor: plugin.author,
        files: manifestFiles,
        marketplaceManifest: plugin.marketplaceManifest,
        strict: plugin.strict,
        format: plugin.format,
      });
      filter = marketplacePluginSubtreeFilter(plugin.key, resolvedManifest);
    }
    const preflight: GitHubSubtreePreflight = inspectGitHubSubtree(
      resolved.snapshot,
      resolved.root,
      filter,
    );
    sourceFiles = preflight.fileCount;
    sourceBytes = preflight.declaredBytes ?? 0;
    if (
      sourceFiles > budget.remainingFiles ||
      (preflight.declaredBytes !== null &&
        preflight.declaredBytes > budget.remainingBytes)
    ) {
      throw new MarketplaceAggregateCapError();
    }
    // The subtree filter matches the projection, so preflight counts, the
    // download below, and every budget already see only projected content.
    const sourceTree = await readGitHubSubtree(
      resolved.snapshot,
      resolved.root,
      filter,
    );
    assertSnapshotActive(signal);
    const files = projectAgentSkillFiles(plugin, sourceTree);
    const downloadedBytes = [...files.values()].reduce(
      (total, content) => total + content.byteLength,
      0,
    );
    if (
      files.size > budget.remainingFiles ||
      downloadedBytes > budget.remainingBytes
    ) {
      throw new MarketplaceAggregateCapError();
    }
    // GitHub tree sizes are authoritative and let the running marketplace
    // budget reserve bytes before blob bodies are fetched. If sizes were
    // omitted, the downloaded count above becomes the reservation.
    sourceBytes = preflight.declaredBytes ?? downloadedBytes;
    // Optional root listing input is separate from the runtime subtree and its
    // preflight: an oversized README must not make a valid plugin unimportable.
    const readmePath =
      resolved.root === '.' ? 'README.md' : `${resolved.root}/README.md`;
    const readmeEntry = resolved.snapshot.entries.find(
      (entry) => isImportableRegularFile(entry) && entry.path === readmePath,
    );
    if (readmeEntry) {
      const maxReadmeBytes = Math.min(
        4 * 1024 * 1024,
        budget.remainingBytes - downloadedBytes,
      );
      if (
        files.size >= budget.remainingFiles ||
        (readmeEntry.size ?? 0) > maxReadmeBytes
      ) {
        loggerFor('plugin-marketplaces').warn(
          'marketplace.listing_readme_skipped',
          { pluginKey: plugin.key, reason: 'fetch-budget' },
        );
      } else {
        try {
          const content = await resolved.snapshot.readFile(readmePath);
          if (content.byteLength <= maxReadmeBytes) {
            files.set('README.md', content);
            sourceFiles += 1;
            sourceBytes += content.byteLength;
          } else {
            loggerFor('plugin-marketplaces').warn(
              'marketplace.listing_readme_skipped',
              { pluginKey: plugin.key, reason: 'fetch-budget' },
            );
          }
        } catch {
          assertSnapshotActive(signal);
          loggerFor('plugin-marketplaces').warn(
            'marketplace.listing_readme_skipped',
            { pluginKey: plugin.key, reason: 'unavailable' },
          );
        }
      }
    }
    const built = buildMarketplacePluginArtifacts({
      pluginKey: plugin.key,
      categories: plugin.categories,
      fallbackDescription: plugin.description,
      fallbackVersion: plugin.version,
      fallbackAuthor: plugin.author,
      files,
      resolvedManifest,
      format: plugin.format,
      itemKind: plugin.agentSkillDirectory === undefined ? 'plugin' : 'skill',
      sourceSkillFile:
        plugin.agentSkillDirectory === undefined
          ? undefined
          : sourceTree.get('SKILL.md'),
      publisherPaths: resolved.snapshot.entries
        .filter(isImportableRegularFile)
        .flatMap((entry) =>
          resolved.root === '.'
            ? [entry.path]
            : entry.path.startsWith(`${resolved.root}/`)
              ? [entry.path.slice(resolved.root.length + 1)]
              : [],
        ),
    });
    const listingInterface = isRecord(resolvedManifest?.interface)
      ? resolvedManifest.interface
      : {};
    const category = boundedDisplayText(listingInterface.category, 128);
    const materializedEntries = [
      ...built.artifacts.claudeTree.entries,
      ...built.artifacts.codexTree.entries,
    ];
    return {
      row: {
        ...built.listing,
        pluginKey: plugin.key,
        name:
          boundedDisplayText(listingInterface.displayName, 128) ?? plugin.name,
        description:
          boundedDisplayText(listingInterface.shortDescription, 4096) ??
          plugin.description,
        version:
          boundedDisplayText(resolvedManifest?.version, 64) ?? plugin.version,
        author: plugin.author,
        categories: plugin.categories.length
          ? plugin.categories
          : category
            ? [category]
            : [],
        contentHash: built.contentHash,
        harnessCompatibility: built.harnessCompatibility,
        harnessCompatibilityError: built.harnessCompatibilityError,
        capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
        memberInventory: built.artifacts.memberInventory,
        claudeTreeManifest: built.artifacts.claudeTree.entries,
        codexProjectionManifest: built.artifacts.codexTree.entries,
        skillAudit: {},
        ...built.flags,
        hooksStripped: built.hooksStripped,
        syncError: null,
        sourceUrl: resolved.sourceUrl,
        license: manifestLicense(resolvedManifest),
      },
      auditRequest: {
        source: resolved.auditSource,
        skillNames: built.artifacts.memberInventory.skills.map(
          (skill) => skill.name,
        ),
      },
      blobs: built.artifacts.blobs,
      materializedFiles: materializedEntries.length,
      materializedBytes: materializedTreeBytes(materializedEntries),
      sourceFiles,
      sourceBytes,
      resolvedRevision,
      aggregateCapExceeded: false,
    };
  } catch (error) {
    if (signal.aborted) throw new MarketplaceSnapshotTimeoutError();
    if (isMarketplaceTransportError(error)) throw error;
    return {
      row: errorPlugin(plugin, error),
      blobs: [],
      materializedFiles: 0,
      materializedBytes: 0,
      sourceFiles,
      sourceBytes,
      resolvedRevision,
      aggregateCapExceeded:
        error instanceof MarketplaceAggregateCapError ||
        error instanceof MarketplaceExternalRepositoryCapError,
    };
  }
}

/** Fetch and fully stage a source without mutating database state. */
export async function loadMarketplaceSnapshot(
  source: MarketplaceSourceSpec,
  dependencies: MarketplaceSnapshotDependencies = {},
): Promise<MarketplaceSnapshot> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new MarketplaceSnapshotTimeoutError()),
    dependencies.snapshotTimeoutMs ?? MARKETPLACE_SNAPSHOT_TIMEOUT_MS,
  );
  const signal = controller.signal;
  const baseGitHubFetch = dependencies.githubFetch ?? fetch;
  let githubRequests = 0;
  const githubFetch: MarketplaceFetch = (input, init) => {
    assertSnapshotActive(signal);
    if (githubRequests >= MARKETPLACE_MAX_GITHUB_REQUESTS) {
      throw new Error(
        `Marketplace GitHub request limit exceeded (${String(MARKETPLACE_MAX_GITHUB_REQUESTS)})`,
      );
    }
    githubRequests += 1;
    return baseGitHubFetch(input, { ...init, signal });
  };
  const boundedDependencies: MarketplaceSnapshotDependencies = {
    ...dependencies,
    githubFetch,
  };
  try {
    let marketplaceRevision: string;
    let marketplaceRepository: GitHubRepositorySnapshot | null = null;
    let manifest: ParsedMarketplaceManifest;
    if (source.type === 'github') {
      marketplaceRepository = await fetchGitHubRepositorySnapshot(
        source,
        githubFetch,
      );
      marketplaceRevision = marketplaceRepository.revision;
      // Prefer Claude when both exist, preserving existing registrations. A
      // present but invalid manifest must fail rather than silently fallback.
      const marketplaceEntries = marketplaceRepository.entries;
      const manifestPath = [
        '.claude-plugin/marketplace.json',
        '.agents/plugins/marketplace.json',
      ].find((path) =>
        marketplaceEntries.some(
          (entry) => isImportableRegularFile(entry) && entry.path === path,
        ),
      );
      if (manifestPath !== undefined && source.skill === undefined) {
        const manifestBytes =
          await marketplaceRepository.readFile(manifestPath);
        if (manifestBytes.byteLength > MARKETPLACE_MANIFEST_MAX_BYTES) {
          throw new Error('marketplace.json exceeds size limit');
        }
        const manifestText = new TextDecoder('utf-8', { fatal: true }).decode(
          manifestBytes,
        );
        manifest = parseMarketplaceManifest(
          manifestText,
          manifestPath === '.agents/plugins/marketplace.json'
            ? 'codex'
            : 'claude',
        );
      } else {
        const agentSkills = detectAgentSkills(marketplaceRepository);
        if (agentSkills.length === 0) {
          throw new Error(
            'Repository does not contain a plugin marketplace manifest (.claude-plugin/marketplace.json) or agent skills (skills/*/SKILL.md)',
          );
        }
        if (agentSkills.length > MARKETPLACE_MAX_PLUGINS) {
          throw new Error(
            `Agent skills repository exceeds ${String(MARKETPLACE_MAX_PLUGINS)} skills`,
          );
        }
        manifest = await synthesizeAgentSkillsMarketplace(
          marketplaceRepository,
          source,
          agentSkills,
        );
      }
    } else {
      const manifestText = await (
        dependencies.publicUrlFetch ?? fetchPublicHttpsText
      )(source.url, {
        maxBytes: MARKETPLACE_MANIFEST_MAX_BYTES,
        maxRedirects: 3,
        timeoutMs: 5000,
        signal,
      });
      marketplaceRevision = createHash('sha256')
        .update(manifestText, 'utf8')
        .digest('hex');
      manifest = parseMarketplaceManifest(
        manifestText,
        new URL(source.url).pathname.endsWith(
          '/.agents/plugins/marketplace.json',
        )
          ? 'codex'
          : 'claude',
      );
    }
    assertSnapshotActive(signal);
    if (source.type === 'github' && source.plugins !== undefined) {
      manifest = selectAllowlistedPlugins(
        manifest,
        source.plugins,
        marketplaceSourceLabel(source),
      );
    }
    if (manifest.plugins.length > MARKETPLACE_MAX_PLUGINS) {
      throw new Error(
        `marketplace.json exceeds ${String(MARKETPLACE_MAX_PLUGINS)} plugins`,
      );
    }
    const rows: StagedMarketplacePlugin[] = [];
    const audits: StagedMarketplaceAudit[] = [];
    const blobs = new Map<string, CapabilityBlobWrite>();
    const cache = new Map<string, Promise<GitHubRepositorySnapshot>>();
    let materializedFiles = 0;
    let materializedBytes = 0;
    let sourceFiles = 0;
    let sourceBytes = 0;
    const externalRevisionBindings: Array<{
      pluginKey: string;
      revision: string;
      contentHash: string | null;
    }> = [];
    for (const [index, plugin] of manifest.plugins.entries()) {
      assertSnapshotActive(signal);
      const runningFiles = Math.max(materializedFiles, sourceFiles);
      const runningBytes = Math.max(materializedBytes, sourceBytes);
      const staged = await buildStagedPlugin(
        plugin,
        marketplaceRepository,
        boundedDependencies,
        cache,
        {
          remainingFiles: MARKETPLACE_MAX_MATERIALIZED_FILES - runningFiles,
          remainingBytes: MARKETPLACE_MAX_MATERIALIZED_BYTES - runningBytes,
        },
        signal,
      );
      if (staged.resolvedRevision !== null) {
        externalRevisionBindings.push({
          pluginKey: plugin.key,
          revision: staged.resolvedRevision,
          contentHash: staged.row.contentHash,
        });
      }
      if (staged.aggregateCapExceeded) {
        rows.push(staged.row);
        for (const remaining of manifest.plugins.slice(index + 1)) {
          rows.push(
            errorPlugin(
              remaining,
              new Error(
                'Marketplace aggregate materialization cap exceeded before plugin ingest',
              ),
            ),
          );
        }
        break;
      }
      const nextFiles = staged.materializedFiles;
      const nextBytes = staged.materializedBytes;
      if (
        staged.row.syncError === null &&
        (materializedFiles + nextFiles > MARKETPLACE_MAX_MATERIALIZED_FILES ||
          materializedBytes + nextBytes > MARKETPLACE_MAX_MATERIALIZED_BYTES)
      ) {
        rows.push(
          errorPlugin(
            plugin,
            new Error('Marketplace aggregate materialization cap exceeded'),
          ),
        );
        for (const remaining of manifest.plugins.slice(index + 1)) {
          rows.push(
            errorPlugin(
              remaining,
              new Error(
                'Marketplace aggregate materialization cap exceeded before plugin ingest',
              ),
            ),
          );
        }
        break;
      }
      rows.push(staged.row);
      if (staged.auditRequest !== undefined) {
        audits.push({ ...staged.auditRequest, row: staged.row });
      }
      materializedFiles += nextFiles;
      materializedBytes += nextBytes;
      sourceFiles += staged.sourceFiles;
      sourceBytes += staged.sourceBytes;
      for (const blob of staged.blobs) blobs.set(blob.sha256, blob);
    }
    await auditStagedMarketplacePlugins(audits, signal, dependencies.audit);
    const coverage = {
      total: rows.length,
      fullyClassified: 0,
      partiallyKnown: 0,
      unknown: 0,
      failed: 0,
      // Rows that failed validation or fetch carry no source evidence.
      syncFailed: 0,
      // Every source row was recomputed; no old success is carried into sync.
      stale: 0,
    };
    for (const row of rows) {
      const known = Object.keys(
        row.harnessCompatibility?.harnesses ?? {},
      ).length;
      if (row.syncError !== null) coverage.syncFailed += 1;
      else if (row.harnessCompatibilityError !== undefined)
        coverage.failed += 1;
      else if (known === PLUGIN_HARNESSES.length) coverage.fullyClassified += 1;
      else if (known > 0) coverage.partiallyKnown += 1;
      else coverage.unknown += 1;
    }
    loggerFor('plugin-marketplaces').info('marketplace.compatibility_summary', {
      ...coverage,
      reasons: {
        classification_failed: coverage.failed,
        sync_failed: coverage.syncFailed,
        insufficient_source_evidence:
          coverage.unknown + coverage.partiallyKnown,
      },
    });
    assertSnapshotActive(signal);
    // The allowlist decides which plugins a confirm promotes, so it is part
    // of the revision an operator previews: changing the seed between
    // preview and confirm surfaces as a revision mismatch, never as a
    // silently different plugin set.
    const allowlist =
      source.type === 'github' && source.plugins !== undefined
        ? [...new Set(source.plugins.map((key) => key.toLowerCase()))].sort()
        : undefined;
    const revision =
      externalRevisionBindings.length === 0 && allowlist === undefined
        ? marketplaceRevision
        : createHash('sha256')
            .update(
              JSON.stringify({
                marketplaceRevision,
                plugins: externalRevisionBindings.sort((left, right) =>
                  left.pluginKey < right.pluginKey
                    ? -1
                    : left.pluginKey > right.pluginKey
                      ? 1
                      : 0,
                ),
                ...(allowlist === undefined ? {} : { allowlist }),
              }),
              'utf8',
            )
            .digest('hex');
    assertSnapshotActive(signal);
    return {
      revision,
      displayName: truncateUnicode(
        manifest.name ?? marketplaceSourceLabel(source),
        96,
      ),
      plugins: rows,
      blobs: [...blobs.values()].sort((left, right) =>
        left.sha256 < right.sha256 ? -1 : left.sha256 > right.sha256 ? 1 : 0,
      ),
    };
  } catch (error) {
    if (signal.aborted) throw new MarketplaceSnapshotTimeoutError();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
