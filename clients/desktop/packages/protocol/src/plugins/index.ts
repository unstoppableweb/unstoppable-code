import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { MarketplaceInfo, PluginInfo } from './catalog';
// ---------------------------------------------------------------------------
// Portable plugin reference wire contracts.
//
// These shapes are the single source of truth for any surface that needs to
// serialize a shareable plugin or skill ref across the desktop/web boundary:
//
//   - pipeline `plugin_collections` defaults
//   - shared (Canopy Server) pipeline payloads
//   - shared Collection items
//   - hook chat `plugins` arrays
//   - top-level `canopy.json.plugins` recommendations
//
// Collection references themselves are intentionally NOT represented here.
// Shared Collections carry their own document contract; any portable plugin
// or skill inside one must still be a `ShareablePluginRef` shape.
//
// This module must remain pure: no Node, Electron, React, Prisma, Next.js, or
// app imports. It runs in the renderer, the main process, and the web app.
//
// `./catalog` carries the neutral plugin-catalog shapes (marketplace/plugin
// rows, per-provider facets, component details) hoisted from desktop-shared;
// this index re-exports it so both charters share the `@canopy/protocol/plugins`
// entry point.
// ---------------------------------------------------------------------------

export * from './catalog';
export * from './selection-ref-owner';
export * from './harness-compatibility';
export * from './harness-installs';
export * from './stand-ins';
export * from './manifest-preview';

/**
 * The ids Codex gives its one official catalog: `openai-api-curated` while
 * signed out (CAN-8488), `openai-curated-remote` for its signed-in remote
 * listing.
 */
export const OFFICIAL_CODEX_MARKETPLACE_IDS: ReadonlySet<string> = new Set([
  'openai-curated',
  'openai-api-curated',
  'openai-curated-remote',
]);

/**
 * The public GitHub repository behind an official marketplace, when the
 * record's own source confirms it: the repository itself, or, for Codex's
 * catalogs, an id-only source reported with Codex provenance. A
 * same-named marketplace added from anywhere else, or one whose source is not
 * known, gets none.
 */
export function officialMarketplaceRepository(
  marketplace: Pick<MarketplaceInfo, 'id'> &
    Partial<Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType'>>,
): string | undefined {
  const codex = OFFICIAL_CODEX_MARKETPLACE_IDS.has(marketplace.id);
  const repository =
    marketplace.id === 'claude-plugins-official'
      ? 'https://github.com/anthropics/claude-plugins-official'
      : codex
        ? 'https://github.com/openai/plugins'
        : undefined;
  const remote = marketplace.sourceUrl
    ?.replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  if (
    !repository ||
    (remote !== repository &&
      !(
        codex &&
        marketplace.sourceType === 'codex' &&
        remote === marketplace.id
      ))
  )
    return undefined;
  return repository;
}

/**
 * The marketplaces here that a shared Codex plugin's marketplace id names
 * (CAN-9966). Each official id names Codex's official catalog under whichever
 * of its ids this computer lists it, its own first, and only where the
 * record's source confirms it. Any other id names itself.
 */
export function codexRefMarketplaces<
  Marketplace extends Parameters<typeof officialMarketplaceRepository>[0],
>(id: string, marketplaces: readonly Marketplace[]): Marketplace[] {
  const wanted = id.trim().toLowerCase();
  const named = (marketplace: Marketplace): boolean =>
    marketplace.id.trim().toLowerCase() === wanted;
  if (!OFFICIAL_CODEX_MARKETPLACE_IDS.has(wanted))
    return marketplaces.filter(named);
  const official = marketplaces.filter(
    (marketplace) =>
      OFFICIAL_CODEX_MARKETPLACE_IDS.has(marketplace.id) &&
      officialMarketplaceRepository(marketplace) !== undefined,
  );
  return [
    ...official.filter(named),
    ...official.filter((marketplace) => !named(marketplace)),
  ];
}

/**
 * The public GitHub package for a manifest-relative path inside an official
 * marketplace checkout. Only the repository-relative path crosses hosts.
 */
export function officialMarketplaceRelativePackageUrl(
  marketplace: Pick<MarketplaceInfo, 'id'> &
    Partial<
      Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType' | 'installLocation'>
    >,
  sourcePath: string | undefined,
): string | undefined {
  const repository = officialMarketplaceRepository(marketplace);
  if (!repository) return undefined;

  const root = marketplace.installLocation
    ?.replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const source = sourcePath?.replace(/\\/g, '/');
  if (!root || !source) return undefined;
  const inside = source === root || source.startsWith(`${root}/`);
  if (!inside && /^(?:\/|[A-Za-z][A-Za-z0-9+.-]*:)/.test(source))
    return undefined;
  const relative = inside ? source.slice(root.length) : source;
  const segments = relative
    .split('/')
    .filter((segment) => segment && segment !== '.');
  if (segments.includes('..') || relative.includes('\0')) return undefined;
  try {
    return [repository, ...segments.map(encodeURIComponent)].join('/');
  } catch {
    return undefined;
  }
}

/**
 * Source of a shareable plugin/skill reference.
 *
 * - `builtin` identifies bundled skills/plugins shipped with Canopy. The `id`
 *   is the stable namespace id (currently always `app`); importers resolve it
 *   to a locally registered built-in source.
 * - `github` identifies any reference hosted on GitHub. The `repo` field is an
 *   `owner/name` pair, validated by the accompanying helper. No protocol or
 *   trailing path is allowed.
 */
export interface ShareableBuiltinSource {
  type: 'builtin';
  /**
   * Stable namespace id for the built-in skill source. Importers resolve this
   * to a locally registered built-in source.
   */
  id: string;
}

export interface ShareableGitHubSource {
  type: 'github';
  /**
   * GitHub repo reference in `owner/name` form, validated by
   * {@link normalizeGitHubRepoRef}. No protocol/scheme or trailing path.
   */
  repo: string;
}

export interface ShareableCodexBuiltinMarketplaceSource {
  type: 'codex-builtin';
  /**
   * Codex-reported built-in marketplace id, for example `openai-curated`.
   */
  id: string;
}

export type ShareablePluginSource =
  | ShareableBuiltinSource
  | ShareableGitHubSource;

export type ShareableCodexPluginSource = ShareableCodexBuiltinMarketplaceSource;

/**
 * Reference to a shareable skill (built-in or GitHub-hosted).
 */
export interface ShareableSkillRef {
  type: 'skill';
  source: ShareablePluginSource;
  skill_name: string;
}

/**
 * Reference to a shareable Claude plugin. Claude plugins are always sourced
 * from a marketplace; that marketplace may be GitHub-backed or the built-in
 * Canopy marketplace (`{ type: 'builtin', id: 'app' }`).
 */
export interface ShareableClaudePluginRef {
  type: 'claude_plugin';
  marketplace: ShareablePluginSource;
  plugin_name: string;
}

/**
 * Provider-neutral marketplace plugin ref. Resolution is model/provider-aware:
 * Codex sessions first try a Codex-native plugin match, then fall back to the
 * Claude plugin path; Claude and Ollama sessions use the Claude plugin path.
 */
export interface ShareableDynamicPluginRef {
  type: 'plugin';
  marketplace: ShareablePluginSource;
  plugin_name: string;
}

/**
 * Reference to a Codex-native plugin. These plugins come from Codex-only
 * marketplaces and are not valid Claude compatibility plugin refs.
 */
export interface ShareableCodexPluginRef {
  type: 'codex_plugin';
  marketplace: ShareableCodexPluginSource;
  plugin_name: string;
}

/**
 * Union of all portable plugin refs. Anything that is _not_ a member of this
 * union (e.g. a Collection ref or a local-only marketplace) is intentionally
 * not portable and must not be serialized into shareable surfaces.
 */
export type ShareablePluginRef =
  | ShareableSkillRef
  | ShareableDynamicPluginRef
  | ShareableClaudePluginRef
  | ShareableCodexPluginRef;

/**
 * CAN-9546: a ref a shared Bot's own plugin list carries. A GitHub
 * marketplace's plugin may name `revision`, the commit (40 hex, lower-case)
 * of its own source the sharer's copy was downloaded at, which the Bot's hash
 * fixes and its install fetches. Never part of a ref's identity key. Every
 * other reader uses {@link ShareablePluginRef} and strips it.
 */
export type PinnedShareablePluginRef =
  | ShareableSkillRef
  | (ShareableDynamicPluginRef & { revision?: string })
  | (ShareableClaudePluginRef & { revision?: string })
  | ShareableCodexPluginRef;

// ---------------------------------------------------------------------------
// Pure normalization / validation helpers.
//
// These run on both the renderer and the server. They must not import Node
// builtins, Electron, or React. They must throw on structurally invalid input
// so callers can distinguish "garbage" from "missing".
// ---------------------------------------------------------------------------

const BUILTIN_SOURCE_ID = 'app';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readShareablePluginSource(
  source: unknown,
): ShareablePluginSource {
  if (!isRecord(source)) {
    throw new Error('Shareable plugin source must be an object');
  }
  if (source.type === 'builtin') {
    if (typeof source.id !== 'string') {
      throw new Error('Built-in plugin source id must be a string');
    }
    return { type: 'builtin', id: source.id };
  }
  if (source.type === 'github') {
    if (typeof source.repo !== 'string') {
      throw new Error('GitHub plugin source repo must be a string');
    }
    return { type: 'github', repo: source.repo };
  }
  throw new Error(
    `Unknown ShareablePluginSource discriminator: ${typeof source.type === 'string' ? source.type : '(missing)'}`,
  );
}

function readShareableCodexPluginSource(
  source: unknown,
): ShareableCodexPluginSource {
  if (!isRecord(source)) {
    throw new Error('Shareable Codex plugin source must be an object');
  }
  if (source.type === 'codex-builtin') {
    if (typeof source.id !== 'string') {
      throw new Error('Codex built-in plugin source id must be a string');
    }
    const id = source.id.trim();
    if (!id) {
      throw new Error('Codex built-in plugin source id must not be empty');
    }
    return { type: 'codex-builtin', id };
  }
  throw new Error(
    `Unknown ShareableCodexPluginSource discriminator: ${typeof source.type === 'string' ? source.type : '(missing)'}`,
  );
}

/**
 * Normalize a GitHub `owner/repo` string.
 *
 * - trims leading/trailing whitespace
 * - lowercases both segments
 * - rejects scheme prefixes, embedded paths, and missing segments
 *
 * Throws on structurally invalid input.
 */
export function normalizeGitHubRepoRef(repo: string): string {
  if (typeof repo !== 'string') {
    throw new Error(`GitHub repo ref must be a string, got ${typeof repo}`);
  }
  const trimmed = repo.trim();
  if (trimmed.length === 0) {
    throw new Error('GitHub repo ref must not be empty');
  }
  if (trimmed.includes('://') || trimmed.startsWith('git@')) {
    throw new Error(
      `GitHub repo ref "${repo}" must not include a scheme/URL prefix`,
    );
  }
  const parts = trimmed.split('/');
  if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
    throw new Error(
      `GitHub repo ref "${repo}" must be formatted as "owner/repo"`,
    );
  }
  return `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
}

export function isValidGitHubRepoRef(repo: unknown): repo is string {
  if (typeof repo !== 'string') return false;
  try {
    normalizeGitHubRepoRef(repo);
    return true;
  } catch {
    return false;
  }
}

/**
 * Return a canonicalized copy of a `ShareablePluginSource`.
 * - `builtin` sources always collapse to `{ type: 'builtin', id: 'app' }`.
 * - `github` sources are returned with a normalized lowercased `owner/repo`.
 */
export function normalizeShareableSource(
  source: ShareablePluginSource,
): ShareablePluginSource {
  if (source.type === 'builtin') {
    return { type: 'builtin', id: BUILTIN_SOURCE_ID };
  }
  return { type: 'github', repo: normalizeGitHubRepoRef(source.repo) };
}

/**
 * Validate a free-form skill name. Skill names must be non-empty, may not
 * contain path separators, and may not include whitespace. This matches the
 * naming rules enforced by the local custom-skill writer.
 */
export function normalizeSkillName(name: string): string {
  if (typeof name !== 'string') {
    throw new Error(`Skill name must be a string, got ${typeof name}`);
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error('Skill name must not be empty');
  }
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`Skill name "${name}" must not contain path separators`);
  }
  if (/\s/.test(trimmed)) {
    throw new Error(`Skill name "${name}" must not contain whitespace`);
  }
  return trimmed;
}

/**
 * Validate a free-form Claude plugin name. Plugin names follow the same rules
 * as skill names (non-empty, no path separators, no whitespace).
 */
export function normalizePluginName(name: string): string {
  if (typeof name !== 'string') {
    throw new Error(`Plugin name must be a string, got ${typeof name}`);
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error('Plugin name must not be empty');
  }
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`Plugin name "${name}" must not contain path separators`);
  }
  if (/\s/.test(trimmed)) {
    throw new Error(`Plugin name "${name}" must not contain whitespace`);
  }
  return trimmed;
}

/**
 * Serialize a `ShareablePluginSource` to a stable string key.
 * - `builtin:app`
 * - `github:<lowercased owner/repo>`
 */
export function serializeShareableSource(
  source: ShareablePluginSource,
): string {
  if (source.type === 'builtin') {
    return 'builtin:app';
  }
  return `github:${normalizeGitHubRepoRef(source.repo)}`;
}

export function serializeCodexPluginSource(
  source: ShareableCodexPluginSource,
): string {
  return `codex-builtin:${source.id.trim().toLowerCase()}`;
}

/**
 * Return a deterministic string key for a `ShareablePluginRef`.
 * Keys are stable across machines and case-insensitive.
 *
 * Examples:
 *   skill:builtin:app:ud-git:commit-messages
 *   skill:github:acme/skills:ud-git:commit-messages
 *   plugin:github:ud/marketplace:browser
 *   claude_plugin:github:ud/marketplace:browser
 *   codex_plugin:codex-builtin:openai-curated:codex-security
 */
export function getShareablePluginRefKey(ref: ShareablePluginRef): string {
  if (ref.type === 'skill') {
    const sourceKey = serializeShareableSource(ref.source);
    const skillName = (ref.skill_name ?? '').trim().toLowerCase();
    return `skill:${sourceKey}:${skillName}`;
  }
  if (ref.type === 'codex_plugin') {
    const marketplaceKey = serializeCodexPluginSource(ref.marketplace);
    const pluginName = (ref.plugin_name ?? '').trim().toLowerCase();
    return `codex_plugin:${marketplaceKey}:${pluginName}`;
  }
  if (ref.type === 'plugin') {
    const marketplaceKey = serializeShareableSource(ref.marketplace);
    const pluginName = (ref.plugin_name ?? '').trim().toLowerCase();
    return `plugin:${marketplaceKey}:${pluginName}`;
  }
  const marketplaceKey =
    ref.marketplace.type === 'builtin'
      ? serializeShareableSource(ref.marketplace)
      : `github:${normalizeGitHubRepoRef(ref.marketplace.repo)}`;
  const pluginName = (ref.plugin_name ?? '').trim().toLowerCase();
  return `claude_plugin:${marketplaceKey}:${pluginName}`;
}

// ---------------------------------------------------------------------------
// Shared plugin identity (CAN-9966, CAN-10001).
//
// The one place that says which names a plugin row goes by in a share: the
// name its marketplace lists it under, and the names an older share used.
// Rows are read loosely, so the daemon's JSON catalog rows use it too.
// ---------------------------------------------------------------------------

/** What the plugin identity reads of a marketplace's plugin row. */
export interface SharedPluginRow {
  readonly name: string;
  readonly provenance?: unknown;
  readonly facets?: unknown;
  /** Read by {@link reviewedPluginRevision} only. */
  readonly externalSource?: unknown;
  readonly cachePath?: unknown;
  readonly sourceChanged?: unknown;
}

const textField = (value: unknown, key: string): string | undefined => {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === 'string' ? field : undefined;
};

/**
 * The marketplace entry a row was installed from. An installed row carries the
 * plugin's own name, so only its provenance names the entry. Uninstall clears
 * provenance and names the facet after the entry again, so until a refresh
 * renames the row too, a facet name that differs from the row's is that entry.
 */
export function recordedClaudeEntryName(
  plugin: SharedPluginRow | undefined,
): string | undefined {
  const facet = isRecord(plugin?.facets) ? plugin.facets.claude : undefined;
  const facetName = textField(facet, 'name');
  return (
    textField(
      isRecord(facet) ? facet.provenance : undefined,
      'marketplaceEntryName',
    ) ??
    textField(plugin?.provenance, 'marketplaceEntryName') ??
    (facetName !== undefined && facetName !== plugin?.name
      ? facetName
      : undefined)
  );
}

/** The name the marketplace lists a plugin under: how a share names it. */
export function listedPluginName(plugin: SharedPluginRow): string {
  return recordedClaudeEntryName(plugin) ?? plugin.name;
}

/** Every name a share may have used for this row, the listed one first. */
export function sharedPluginNames(plugin: SharedPluginRow): string[] {
  const facet = isRecord(plugin.facets) ? plugin.facets.claude : undefined;
  const installedName =
    textField(
      isRecord(facet) ? facet.provenance : undefined,
      'installedName',
    ) ?? textField(plugin.provenance, 'installedName');
  return [
    listedPluginName(plugin),
    plugin.name,
    ...(installedName === undefined ? [] : [installedName]),
  ];
}

export const samePluginName = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * The row a shared plugin's name means (CAN-9966): the one its marketplace
 * lists under that name, or else, for a share from before that name was sent,
 * the one that calls itself that. Between a Claude plugin installed from that
 * entry and a Codex one of the same name, the installed one.
 */
export function sharedPluginRow<Row extends SharedPluginRow>(
  plugins: readonly Row[],
  name: string,
): Row | undefined {
  const listed = plugins.filter((row) =>
    samePluginName(listedPluginName(row), name),
  );
  return (
    listed.find((row) => recordedClaudeEntryName(row) !== undefined) ??
    listed[0] ??
    plugins.find((row) => samePluginName(row.name, name))
  );
}

/** The marketplace fields a plugin's share reference depends on. */
export interface ShareablePluginMarketplace {
  readonly id: string;
  readonly builtIn?: boolean;
  readonly sourceType?: string;
  readonly sourceUrl: string;
}

/**
 * The reference a plugin row is shared by (CAN-10032), the one builder every
 * kind of share uses: named as its marketplace lists it, since another
 * computer knows only the listing until it installs the plugin; a Codex
 * plugin by its own name. `repoOf` is the host's GitHub parser, `undefined`
 * for a source no share may name.
 */
export function buildShareablePluginRef(
  plugin: SharedPluginRow,
  marketplace: ShareablePluginMarketplace,
  repoOf: (sourceUrl: string) => string | undefined,
): ShareablePluginRef | undefined {
  const ownName = plugin.name.trim();
  if (ownName.length === 0) return undefined;
  const listedName = listedPluginName(plugin).trim() || ownName;
  const facets = isRecord(plugin.facets) ? plugin.facets : undefined;
  const claude = isRecord(facets?.claude);
  const codex = isRecord(facets?.codex);
  const builtIn = marketplace.builtIn === true;
  if (claude && codex) {
    if (builtIn)
      return {
        type: 'plugin',
        marketplace: { type: 'builtin', id: 'app' },
        plugin_name: listedName,
      };
    const repo = repoOf(marketplace.sourceUrl);
    if (repo !== undefined)
      return {
        type: 'plugin',
        marketplace: { type: 'github', repo },
        plugin_name: listedName,
      };
  }
  if (marketplace.sourceType === 'codex' || (codex && !claude))
    return {
      type: 'codex_plugin',
      marketplace: { type: 'codex-builtin', id: marketplace.id },
      plugin_name: ownName,
    };
  if (builtIn)
    return {
      type: 'claude_plugin',
      marketplace: { type: 'builtin', id: 'app' },
      plugin_name: listedName,
    };
  const repo = repoOf(marketplace.sourceUrl);
  return repo === undefined
    ? undefined
    : {
        type: 'claude_plugin',
        marketplace: { type: 'github', repo },
        plugin_name: listedName,
      };
}

const PLUGIN_REVISION = /^[0-9a-f]{40}$/;

/** CAN-10045: a full lower-case commit, the only revision a ref can pin. */
export function isPluginRevision(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_REVISION.test(value);
}

/**
 * CAN-9546: a kept revision, which only a GitHub marketplace's plugin can
 * carry. Any other value is invalid, never dropped: it is part of the hash.
 */
function readPluginRevision(
  value: unknown,
  marketplace: ShareablePluginSource,
): { revision?: string } {
  if (value === undefined) return {};
  const revision = typeof value === 'string' ? value.toLowerCase() : '';
  if (marketplace.type !== 'github' || !PLUGIN_REVISION.test(revision))
    throw new Error('Plugin revision must be a full commit SHA');
  return { revision };
}

/**
 * CAN-9546 rule R2: the commit a row's own copy was downloaded at, when the
 * row is fetched from its own source, its copy is here and that source has
 * not changed since. Undefined otherwise (a plugin hosted in its marketplace,
 * a built-in, a removed copy).
 */
export function reviewedPluginRevision(
  plugin: SharedPluginRow,
): string | undefined {
  if (
    !isRecord(plugin.externalSource) ||
    typeof plugin.cachePath !== 'string' ||
    plugin.sourceChanged === true
  )
    return undefined;
  const commit = textField(plugin.provenance, 'commit')?.toLowerCase();
  return commit !== undefined && PLUGIN_REVISION.test(commit)
    ? commit
    : undefined;
}

/** `ref` pinned to its row's {@link reviewedPluginRevision} (CAN-9546). */
export function withReviewedRevision(
  ref: ShareablePluginRef,
  plugin: SharedPluginRow,
): PinnedShareablePluginRef {
  if (
    (ref.type !== 'plugin' && ref.type !== 'claude_plugin') ||
    ref.marketplace.type !== 'github'
  )
    return ref;
  const revision = reviewedPluginRevision(plugin);
  return revision === undefined ? ref : { ...ref, revision };
}

/** A plugin ref's key and its `plugin` / `claude_plugin` twin's. */
export function equivalentShareablePluginRefKeys(
  ref: ShareablePluginRef,
): string[] {
  const key = getShareablePluginRefKey(ref);
  if (ref.type === 'plugin')
    return [key, getShareablePluginRefKey({ ...ref, type: 'claude_plugin' })];
  if (ref.type === 'claude_plugin')
    return [key, getShareablePluginRefKey({ ...ref, type: 'plugin' })];
  return [key];
}

/** The keys a share may have named a plugin row by. */
export interface PluginShareKeys {
  /** Its ref as listed, and its twin: how a share names it now. */
  readonly listed: readonly string[];
  /** Those and its ref under its other names, as an older share named it. */
  readonly all: readonly string[];
}

/**
 * The rows a share's key names (CAN-10001), the one lookup every kind of
 * share uses: those listed under it, or else, for an older share, those it
 * named by another of their names.
 */
export function sharedPluginMatches<Row>(
  targetKeys: readonly string[],
  rows: readonly Row[],
  keysOf: (row: Row) => PluginShareKeys | undefined,
): Row[] {
  const named = (keys: readonly string[] | undefined): boolean =>
    keys?.some((key) => targetKeys.includes(key)) === true;
  const listed = rows.filter((row) => named(keysOf(row)?.listed));
  return listed.length > 0
    ? listed
    : rows.filter((row) => named(keysOf(row)?.all));
}

// ---------------------------------------------------------------------------
// Shared plugin registry (CAN-2323).
//
// Registry entries contain portable references and display metadata only.
// Plugin content remains at its built-in or GitHub-backed source.
// ---------------------------------------------------------------------------

export const PLUGIN_SHARE_PATH_PREFIX =
  MARKETPLACE_PUBLIC_SHARE_PREFIXES.plugin;

export function pluginSharePath(externalId: string): string {
  return `${PLUGIN_SHARE_PATH_PREFIX}/${externalId}`;
}

export const MAX_SHARED_PLUGIN_NAME_LENGTH = 256;
export const MAX_SHARED_PLUGIN_DESCRIPTION_LENGTH = 2000;

export type SharedPluginShareScope = 'private' | 'team' | 'organization';

export interface SharedPluginPublicShareInfo {
  externalId: string;
  pinnedRefKey: string;
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedPluginSummary {
  /** Viewer-specific canonical mutation verdict; absent on older servers. */
  canUpdate?: boolean;
  /** Viewer-specific canonical delete verdict; absent on older servers. */
  canDelete?: boolean;
  owner: ResourceOwner;
  shareScope: SharedPluginShareScope;
  createdBy: { id: string; name: string | null };
  externalId: string;
  refKey: string;
  ref: ShareablePluginRef;
  name: string;
  description: string | null;
  marketplaceOrigin: string;
  createdAt: string;
  updatedAt: string;
  publicShare?: SharedPluginPublicShareInfo | null;
}

// Deliberately distinct for API symmetry; v1 has no detail-only fields.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SharedPluginDetail extends SharedPluginSummary {}

export interface ListSharedPluginsRequest {
  serverId: string;
  createdBy?: 'me' | 'anyone';
  query?: string;
}

export interface ListSharedPluginsResponse {
  serverId: string;
  data: SharedPluginSummary[];
}

export interface SharedPluginGetRequest {
  serverId: string;
  remoteId: string;
}

/**
 * CAN-10044 rule L5: the plugin link reader version a pin-reading client asks
 * for. Only a reader of version 2 gets the commit a public link pins.
 */
export const SHARED_PLUGIN_READER_VERSION = 2;
export const SHARED_PLUGIN_READER_VERSION_HEADER =
  'X-Shared-Plugin-Reader-Version';

export interface SharedPluginCreateRequest {
  serverId: string;
  /**
   * CAN-10044 rule L1: Electron main may pin a GitHub plugin to the commit
   * its catalog reviewed; a renderer's own pin is dropped before that.
   */
  ref: PinnedShareablePluginRef;
  name: string;
  description?: string | null;
  shareScope?: SharedPluginShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface SharedPluginUpdateRequest extends SharedPluginCreateRequest {
  remoteId: string;
}

export interface SharedPluginDeleteRequest {
  serverId: string;
  remoteId: string;
}

export interface PublishSharedPluginPublicShareResponse {
  publicShare: SharedPluginPublicShareInfo;
}

/**
 * Return a normalized copy of a `ShareablePluginRef`. Throws on structurally
 * invalid input (unknown discriminator, malformed source, empty name).
 */
export function normalizeShareablePluginRef(ref: unknown): ShareablePluginRef {
  return normalizeRef(ref, false);
}

/**
 * {@link normalizeShareablePluginRef}, keeping a plugin's reviewed commit
 * (CAN-9546). Only a shared Bot's own plugin list is read with it.
 */
export function normalizePinnedShareablePluginRef(
  ref: unknown,
): PinnedShareablePluginRef {
  return normalizeRef(ref, true);
}

function normalizeRef(
  ref: unknown,
  keepRevision: boolean,
): PinnedShareablePluginRef {
  if (!isRecord(ref)) {
    throw new Error('ShareablePluginRef must be an object');
  }
  // CAN-10044: a pin only a GitHub marketplace's plugin can carry; on any
  // other kind it is invalid, never dropped.
  if (
    keepRevision &&
    ref.revision !== undefined &&
    ref.type !== 'plugin' &&
    ref.type !== 'claude_plugin'
  )
    throw new Error('Plugin revision must be a full commit SHA');
  if (ref.type === 'skill') {
    if (typeof ref.skill_name !== 'string') {
      throw new Error('Skill name must be a string');
    }
    return {
      type: 'skill',
      source: normalizeShareableSource(readShareablePluginSource(ref.source)),
      skill_name: normalizeSkillName(ref.skill_name),
    };
  }
  if (ref.type === 'claude_plugin') {
    if (typeof ref.plugin_name !== 'string') {
      throw new Error('Plugin name must be a string');
    }
    // Marketplace plugins may be GitHub-backed or built-in. Any other source
    // discriminator is rejected by readShareablePluginSource; normalization
    // collapses builtin sources to `{ type: 'builtin', id: 'app' }` and keeps
    // GitHub repos lowercased via normalizeGitHubRepoRef.
    const marketplace = normalizeShareableSource(
      readShareablePluginSource(ref.marketplace),
    );
    return {
      type: 'claude_plugin',
      marketplace,
      plugin_name: normalizePluginName(ref.plugin_name),
      ...(keepRevision ? readPluginRevision(ref.revision, marketplace) : {}),
    };
  }
  if (ref.type === 'plugin') {
    if (typeof ref.plugin_name !== 'string') {
      throw new Error('Plugin name must be a string');
    }
    const marketplace = normalizeShareableSource(
      readShareablePluginSource(ref.marketplace),
    );
    return {
      type: 'plugin',
      marketplace,
      plugin_name: normalizePluginName(ref.plugin_name),
      ...(keepRevision ? readPluginRevision(ref.revision, marketplace) : {}),
    };
  }
  if (ref.type === 'codex_plugin') {
    if (typeof ref.plugin_name !== 'string') {
      throw new Error('Plugin name must be a string');
    }
    return {
      type: 'codex_plugin',
      marketplace: readShareableCodexPluginSource(ref.marketplace),
      plugin_name: normalizePluginName(ref.plugin_name),
    };
  }
  throw new Error(
    `Unknown ShareablePluginRef discriminator: ${typeof ref.type === 'string' ? ref.type : '(missing)'}`,
  );
}

/**
 * Type-narrowing helper that returns `true` only if `value` is a structurally
 * valid `ShareablePluginRef`. Does not throw.
 */
export function isShareablePluginRef(
  value: unknown,
): value is ShareablePluginRef {
  if (typeof value !== 'object' || value === null) return false;
  try {
    normalizeShareablePluginRef(value);
    return true;
  } catch {
    return false;
  }
}

// Install status rules, shared by the renderer, ui-shared and the main
// process's shared imports (CAN-6003).

/**
 * True when a plugin is hosted externally and has not yet been installed
 * (cloned/cached) — it has an external source but no resolved details on any
 * facet or at the top level. Mirrors PluginDetailView's `needsInstall`.
 */
export function pluginNeedsInstall(plugin: PluginInfo): boolean {
  if (plugin.parked) return false;
  if (!plugin.externalSource) {
    return false;
  }
  return !pluginHasContent(plugin);
}

/** Count of plugins in a marketplace that still need installing. */
export function countPluginsNeedingInstall(
  marketplace: MarketplaceInfo,
): number {
  return marketplace.plugins.filter(pluginNeedsInstall).length;
}

/** Resolved content on any provider is authoritative, including empty manifests. */
export function pluginHasContent(plugin: PluginInfo): boolean {
  return (
    !!plugin.facets.claude?.details ||
    !!plugin.facets.codex?.details ||
    !!plugin.facets.codexCompatibility?.details ||
    !!plugin.details
  );
}
