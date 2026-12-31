import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { MarketplaceInfo, PluginInfo } from './catalog';

export * from './catalog';
export * from './selection-ref-owner';
export * from './harness-compatibility';
export * from './harness-installs';
export * from './stand-ins';
export * from './manifest-preview';

export const OFFICIAL_CODEX_MARKETPLACE_IDS: ReadonlySet<string> = new Set([
  'openai-curated',
  'openai-api-curated',
  'openai-curated-remote',
]);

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

export interface ShareableBuiltinSource {
  type: 'builtin';
  id: string;
}

export interface ShareableGitHubSource {
  type: 'github';
  repo: string;
}

export interface ShareableCodexBuiltinMarketplaceSource {
  type: 'codex-builtin';
  id: string;
}

export type ShareablePluginSource =
  | ShareableBuiltinSource
  | ShareableGitHubSource;

export type ShareableCodexPluginSource = ShareableCodexBuiltinMarketplaceSource;

export interface ShareableSkillRef {
  type: 'skill';
  source: ShareablePluginSource;
  skill_name: string;
}

export interface ShareableClaudePluginRef {
  type: 'claude_plugin';
  marketplace: ShareablePluginSource;
  plugin_name: string;
}

export interface ShareableDynamicPluginRef {
  type: 'plugin';
  marketplace: ShareablePluginSource;
  plugin_name: string;
}

export interface ShareableCodexPluginRef {
  type: 'codex_plugin';
  marketplace: ShareableCodexPluginSource;
  plugin_name: string;
}

export type ShareablePluginRef =
  | ShareableSkillRef
  | ShareableDynamicPluginRef
  | ShareableClaudePluginRef
  | ShareableCodexPluginRef;

export type PinnedShareablePluginRef =
  | ShareableSkillRef
  | (ShareableDynamicPluginRef & { revision?: string })
  | (ShareableClaudePluginRef & { revision?: string })
  | ShareableCodexPluginRef;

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

export function normalizeShareableSource(
  source: ShareablePluginSource,
): ShareablePluginSource {
  if (source.type === 'builtin') {
    return { type: 'builtin', id: BUILTIN_SOURCE_ID };
  }
  return { type: 'github', repo: normalizeGitHubRepoRef(source.repo) };
}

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

export interface SharedPluginRow {
  readonly name: string;
  readonly provenance?: unknown;
  readonly facets?: unknown;
  readonly externalSource?: unknown;
  readonly cachePath?: unknown;
  readonly sourceChanged?: unknown;
}

const textField = (value: unknown, key: string): string | undefined => {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === 'string' ? field : undefined;
};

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

export function listedPluginName(plugin: SharedPluginRow): string {
  return recordedClaudeEntryName(plugin) ?? plugin.name;
}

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

export interface ShareablePluginMarketplace {
  readonly id: string;
  readonly builtIn?: boolean;
  readonly sourceType?: string;
  readonly sourceUrl: string;
}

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

export function isPluginRevision(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_REVISION.test(value);
}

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

export interface PluginShareKeys {
  readonly listed: readonly string[];
  readonly all: readonly string[];
}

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
  canUpdate?: boolean;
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

export const SHARED_PLUGIN_READER_VERSION = 2;
export const SHARED_PLUGIN_READER_VERSION_HEADER =
  'X-Shared-Plugin-Reader-Version';

export interface SharedPluginCreateRequest {
  serverId: string;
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

export function normalizeShareablePluginRef(ref: unknown): ShareablePluginRef {
  return normalizeRef(ref, false);
}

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

export function pluginNeedsInstall(plugin: PluginInfo): boolean {
  if (plugin.parked) return false;
  if (!plugin.externalSource) {
    return false;
  }
  return !pluginHasContent(plugin);
}

export function countPluginsNeedingInstall(
  marketplace: MarketplaceInfo,
): number {
  return marketplace.plugins.filter(pluginNeedsInstall).length;
}

export function pluginHasContent(plugin: PluginInfo): boolean {
  return (
    !!plugin.facets.claude?.details ||
    !!plugin.facets.codex?.details ||
    !!plugin.facets.codexCompatibility?.details ||
    !!plugin.details
  );
}
