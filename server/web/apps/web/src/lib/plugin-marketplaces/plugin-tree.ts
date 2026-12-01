import { createHash } from 'node:crypto';
import type {
  ClaudePluginManifest,
  PluginFileContent,
} from '@canopy/plugin-interop';
import {
  CANOPY_COMPATIBILITY_VERSION,
  buildPluginMemberInventory,
  classifyHarnessCompatibility,
  PLUGIN_HARNESSES,
  type CompatibilityFacetEvidence,
  type PublisherPluginManifest,
} from '@canopy/plugin-interop';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';
import {
  buildPluginTreeArtifacts,
  type CuratedPluginTreeArtifacts,
} from '@/lib/curated-plugins/admin/plugin-tree-materialization';
import {
  isPortableCapabilityBundlePathSegment,
  validateCapabilityBundle,
} from '@canopy/protocol/capability-bundle';
import yaml from 'js-yaml';
import {
  extractListingMetadata,
  type MarketplaceListingMetadata,
} from './listing-metadata';
import { isSafeMarketplacePath } from './marketplace-manifest';

const MARKETPLACE_COMPONENT_FRONTMATTER_MAX_BYTES = 64 * 1024;
const DEFAULT_MCP_CONFIG_PATH = '.mcp.json';
const DEFAULT_LSP_CONFIG_PATH = '.lsp.json';
const RUNTIME_SUPPORT_ROOTS = ['assets', 'references', 'scripts'] as const;
const MANIFEST_PATH_KEYS = ['skills', 'commands', 'agents'] as const;
type ManifestPathKey = (typeof MANIFEST_PATH_KEYS)[number];
const DEFAULT_COMPONENT_ROOTS: Readonly<Record<ManifestPathKey, string>> = {
  skills: 'skills',
  commands: 'commands',
  agents: 'agents',
};
const SAFE_COMPONENT_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'argument-hint',
  'allowed-tools',
  'model',
  'context',
  'agent',
  'user-invocable',
  'disable-model-invocation',
  'license',
  'compatibility',
  'metadata',
  'tools',
  'disallowedTools',
  'permissionMode',
  'maxTurns',
  'skills',
  'memory',
  'background',
  'isolation',
  'color',
  'effort',
]);

export interface BuildMarketplacePluginArtifactsInput {
  pluginKey: string;
  categories: readonly string[];
  fallbackDescription: string;
  fallbackVersion: string | null;
  fallbackAuthor: Readonly<Record<string, unknown>> | null;
  files: ReadonlyMap<string, Buffer>;
  marketplaceManifest?: Readonly<Record<string, unknown>>;
  strict?: boolean;
  format?: 'claude' | 'codex';
  resolvedManifest?: Readonly<Record<string, unknown>>;
  /** Full publisher tree listing, relative to this plugin root, before filtering. */
  publisherPaths?: readonly string[];
  /** Standalone skill ingestion has its own semantics, never a synthetic native manifest. */
  itemKind?: 'plugin' | 'skill';
  /** Original standalone entrypoint, before projection under a generated plugin. */
  sourceSkillFile?: Buffer;
}

export interface MarketplacePluginArtifacts {
  harnessCompatibility?: HarnessCompatibility;
  /** Bounded diagnostic only, excluded from runtime artifacts and identity. */
  harnessCompatibilityError?: 'classification_failed';
  listing: MarketplaceListingMetadata;
  artifacts: CuratedPluginTreeArtifacts;
  contentHash: string;
  hooksStripped: boolean;
  flags: {
    hasSkills: boolean;
    hasCommands: boolean;
    hasAgents: boolean;
    mcpOnly: boolean;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringOrStringArray(value: unknown): string | string[] | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return [...value];
  }
  return undefined;
}

function stringArrayOrRecord(
  value: unknown,
): string | string[] | Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  return stringOrStringArray(value);
}

function pluginManifest(value: Record<string, unknown>): ClaudePluginManifest {
  const author = isRecord(value.author)
    ? {
        name: optionalString(value.author.name) ?? '',
        ...(optionalString(value.author.email) === undefined
          ? {}
          : { email: optionalString(value.author.email) }),
      }
    : undefined;
  return {
    ...(optionalString(value.name) === undefined
      ? {}
      : { name: optionalString(value.name) }),
    ...(optionalString(value.version) === undefined
      ? {}
      : { version: optionalString(value.version) }),
    ...(optionalString(value.description) === undefined
      ? {}
      : { description: optionalString(value.description) }),
    ...(optionalString(value.homepage) === undefined
      ? {}
      : { homepage: optionalString(value.homepage) }),
    ...(author === undefined ? {} : { author }),
    ...(stringOrStringArray(value.skills) === undefined
      ? {}
      : { skills: stringOrStringArray(value.skills) }),
    ...(stringOrStringArray(value.commands) === undefined
      ? {}
      : { commands: stringOrStringArray(value.commands) }),
    ...(stringOrStringArray(value.agents) === undefined
      ? {}
      : { agents: stringOrStringArray(value.agents) }),
    ...(stringOrStringArray(value.apps) === undefined
      ? {}
      : { apps: stringOrStringArray(value.apps) }),
    ...(stringArrayOrRecord(value.hooks) === undefined
      ? {}
      : { hooks: stringArrayOrRecord(value.hooks) }),
    ...(stringArrayOrRecord(value.mcpServers) === undefined
      ? {}
      : { mcpServers: stringArrayOrRecord(value.mcpServers) }),
    ...(stringArrayOrRecord(value.lspServers) === undefined
      ? {}
      : { lspServers: stringArrayOrRecord(value.lspServers) }),
  };
}

/** Derive only from original source bytes; generated artifacts carry no provenance. */
function sourceCompatibility(
  input: BuildMarketplacePluginArtifactsInput,
  manifest: Readonly<Record<string, unknown>>,
): HarnessCompatibility | undefined {
  const paths = input.publisherPaths;
  if (input.itemKind === 'skill') {
    return classifyHarnessCompatibility({
      kind: 'skill',
      complete:
        paths !== undefined &&
        (!paths.includes('SKILL.md') || input.sourceSkillFile !== undefined),
      hasContent: (input.sourceSkillFile?.byteLength ?? 0) > 0,
    });
  }
  const publisherManifests: PublisherPluginManifest[] = [];
  const unreadPublisherManifests: string[] = [];
  for (const path of paths ?? []) {
    if (
      ![
        '.claude-plugin/plugin.json',
        '.codex-plugin/plugin.json',
        '.cursor-plugin/plugin.json',
        '.github/plugin/plugin.json',
      ].includes(path)
    )
      continue;
    const bytes = input.files.get(path);
    if (bytes === undefined) {
      // The download filter fetches only some native manifests.
      unreadPublisherManifests.push(path);
      continue;
    }
    try {
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      publisherManifests.push({ path, manifest: value });
    } catch {
      // Malformed optional native evidence must not fail artifact generation.
    }
  }
  const inventory = buildPluginMemberInventory({
    files: input.files,
    manifest: pluginManifest({ ...manifest }),
  });
  const referencedPaths = new Set([
    ...referencedConfigPaths(input.pluginKey, 'hooks', manifest.hooks),
    ...referencedConfigPaths(
      input.pluginKey,
      'mcpServers',
      manifest.mcpServers,
    ),
    ...referencedConfigPaths(
      input.pluginKey,
      'lspServers',
      manifest.lspServers,
    ),
  ]);
  const configPaths = [
    '.app.json',
    '.mcp.json',
    '.lsp.json',
    'hooks/hooks.json',
    ...referencedPaths,
  ];
  const configs = new Map<string, Record<string, unknown>>();
  const sourceFilter = marketplacePluginSubtreeFilter(
    input.pluginKey,
    manifest,
  );
  let complete =
    paths !== undefined &&
    paths.every((path) => !sourceFilter(path) || input.files.has(path));
  for (const path of configPaths) {
    const present = paths?.includes(path);
    if (!present && !input.files.has(path)) {
      // Defaults may be absent, but an explicitly referenced config may not.
      if (referencedPaths.has(path)) complete = false;
      continue;
    }
    const bytes = input.files.get(path);
    if (bytes === undefined) {
      complete = false;
      continue;
    }
    try {
      const config: unknown = JSON.parse(bytes.toString('utf8'));
      if (!isRecord(config)) complete = false;
      else configs.set(path, config);
    } catch {
      complete = false;
    }
  }
  const declaredConfigs = (key: string, fallback: string) => {
    const value = manifest[key];
    if (isRecord(value)) return [value];
    if (value !== undefined && stringOrStringArray(value) === undefined) {
      complete = false;
      return [];
    }
    return (
      value === undefined
        ? [fallback]
        : referencedConfigPaths(input.pluginKey, key, value)
    ).flatMap((path) => {
      const config = configs.get(path);
      return config ? [config] : [];
    });
  };
  // Inventory intentionally skips malformed members. That is not evidence
  // those members are absent: keep conversion metadata unknown instead.
  for (const config of declaredConfigs('hooks', 'hooks/hooks.json')) {
    if (config.hooks !== undefined && !isRecord(config.hooks)) complete = false;
    if (
      config.modules !== undefined &&
      (!Array.isArray(config.modules) ||
        config.modules.some((module) => typeof module !== 'string'))
    )
      complete = false;
    const hooks = isRecord(config.hooks) ? config.hooks : config;
    for (const [event, entries] of Object.entries(hooks)) {
      if (event === 'modules') continue;
      if (
        !Array.isArray(entries) ||
        entries.some((entry) => {
          if (!isRecord(entry)) return true;
          if (entry.matcher !== undefined && typeof entry.matcher !== 'string')
            return true;
          if (entry.hooks !== undefined && !Array.isArray(entry.hooks))
            return true;
          const members = Array.isArray(entry.hooks) ? entry.hooks : [entry];
          return members.some(
            (member) =>
              !isRecord(member) ||
              (member.type !== undefined && typeof member.type !== 'string') ||
              (member.async !== undefined &&
                typeof member.async !== 'boolean') ||
              ((member.type === undefined || member.type === 'command') &&
                (typeof member.command !== 'string' || !member.command.trim())),
          );
        })
      ) {
        complete = false;
      }
    }
  }
  for (const config of declaredConfigs('lspServers', '.lsp.json')) {
    if (
      Object.values(config).some(
        (definition) =>
          !isRecord(definition) ||
          typeof definition.command !== 'string' ||
          !definition.command.trim(),
      )
    )
      complete = false;
  }
  if (
    manifest.apps !== undefined &&
    stringOrStringArray(manifest.apps) === undefined
  )
    complete = false;
  const mcpConfigs = declaredConfigs('mcpServers', '.mcp.json');
  const definitions = mcpConfigs.flatMap((config) =>
    Object.values(isRecord(config.mcpServers) ? config.mcpServers : config),
  );
  if (
    definitions.length !== inventory.mcpServers.length ||
    definitions.some(
      (definition) =>
        !isRecord(definition) ||
        definition.providerConnector !== undefined ||
        (definition.type !== undefined &&
          !['stdio', 'http', 'sse'].includes(String(definition.type))) ||
        !(
          (typeof definition.command === 'string' &&
            definition.command.trim()) ||
          (typeof definition.url === 'string' && definition.url.trim())
        ),
    )
  )
    complete = false;
  const legacySse = definitions.some(
    (definition) => isRecord(definition) && definition.type === 'sse',
  );
  const cursorSkills = buildPluginMemberInventory({
    files: input.files,
    manifest: pluginManifest({ ...manifest }),
    skillRootMode: 'children-only',
  }).skills;
  const cursorSkillPaths = new Set(cursorSkills.map((skill) => skill.path));
  const facet: CompatibilityFacetEvidence = {
    complete,
    inventory,
    rootApp: paths?.includes('.app.json') ?? false,
    cursorSkillCount: cursorSkills.length,
    cursorMissingSkills: inventory.skills.some(
      (skill) => !cursorSkillPaths.has(skill.path),
    ),
    // Conventional plugin MCP definitions have no account-only connection
    // semantics. Unknown definitions are excluded below, not guessed loadable.
    // Legacy SSE support is not established for every harness, so a plugin
    // with an SSE server stays unknown rather than reading Full.
    mcpHarnesses: inventory.mcpServers.map(() =>
      legacySse
        ? undefined
        : PLUGIN_HARNESSES.filter((id) => id !== 'antigravity'),
    ),
  };
  const facets: {
    claude?: CompatibilityFacetEvidence;
    codex?: CompatibilityFacetEvidence;
  } = input.format === 'codex' ? { codex: facet } : { claude: facet };
  // The other publisher facet wins for some targets, but its custom roots
  // were not necessarily downloaded by this facet's subtree filter.
  if (input.format === 'codex' && paths?.includes('.claude-plugin/plugin.json'))
    facets.claude = { ...facet, complete: false };
  if (input.format !== 'codex' && paths?.includes('.codex-plugin/plugin.json'))
    facets.codex = { ...facet, complete: false };
  return classifyHarnessCompatibility({
    kind: 'plugin',
    publisherManifests,
    unreadPublisherManifests,
    facets,
  });
}

function fallbackManifest(
  input: BuildMarketplacePluginArtifactsInput,
): Record<string, unknown> {
  return {
    name: input.pluginKey,
    description: input.fallbackDescription,
    ...(input.fallbackVersion === null
      ? {}
      : { version: input.fallbackVersion }),
    ...(input.fallbackAuthor === null ? {} : { author: input.fallbackAuthor }),
  };
}

function renderManifest(value: Readonly<Record<string, unknown>>): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** A hooks file reduced to its Mod `modules` list, or null when it has none. */
function modulesOnlyHooksFile(content: PluginFileContent): string | null {
  try {
    const parsed: unknown = JSON.parse(
      typeof content === 'string' ? content : new TextDecoder().decode(content),
    );
    return isRecord(parsed) && Array.isArray(parsed.modules)
      ? JSON.stringify({ modules: parsed.modules })
      : null;
  } catch {
    return null;
  }
}

function hookPath(path: string): boolean {
  const segments = path.toLowerCase().split('/');
  return (
    segments.includes('hooks') || path.toLowerCase().endsWith('hooks.json')
  );
}

function isBundleSafeMarketplacePath(path: string): boolean {
  return (
    isSafeMarketplacePath(path) &&
    path.split('/').every(isPortableCapabilityBundlePathSegment)
  );
}

function normalizedManifestPath(
  pluginKey: string,
  key: string,
  value: string,
): string {
  const normalized = value.replace(/^\.\//, '').replace(/\/$/, '');
  if (!isBundleSafeMarketplacePath(normalized)) {
    throw new Error(
      `plugin "${pluginKey}" manifest ${key} path "${value}" is unsafe`,
    );
  }
  return normalized;
}

function referencedConfigPaths(
  pluginKey: string,
  key: string,
  value: unknown,
): string[] {
  const values =
    typeof value === 'string'
      ? [value]
      : Array.isArray(value) && value.every((item) => typeof item === 'string')
        ? value
        : [];
  return values.map((path) => normalizedManifestPath(pluginKey, key, path));
}

interface ComponentPaths {
  roots: Readonly<Record<ManifestPathKey, readonly string[]>>;
  manifest: Pick<ClaudePluginManifest, ManifestPathKey>;
}

function componentPaths(
  pluginKey: string,
  rawManifest: Readonly<Record<string, unknown>>,
): ComponentPaths {
  const roots: Record<ManifestPathKey, readonly string[]> = {
    skills: [],
    commands: [],
    agents: [],
  };
  const manifest: Pick<ClaudePluginManifest, ManifestPathKey> = {};
  for (const key of MANIFEST_PATH_KEYS) {
    const raw = rawManifest[key];
    if (raw === undefined) {
      roots[key] = [DEFAULT_COMPONENT_ROOTS[key]];
      continue;
    }
    const values =
      typeof raw === 'string'
        ? [raw]
        : Array.isArray(raw) && raw.every((value) => typeof value === 'string')
          ? [...raw]
          : null;
    if (values === null) {
      throw new Error(
        `plugin "${pluginKey}" manifest ${key} must be a path or path array`,
      );
    }
    const normalized = values.map((value) =>
      normalizedManifestPath(pluginKey, key, value),
    );
    roots[key] =
      normalized.length === 0 ? [DEFAULT_COMPONENT_ROOTS[key]] : normalized;
    manifest[key] = typeof raw === 'string' ? normalized[0] : normalized;
  }
  return { roots, manifest };
}

/** Closed runtime manifest: metadata plus validated component roots only. */
function runtimeManifest(
  rawManifest: Readonly<Record<string, unknown>>,
  paths: ComponentPaths,
): Record<string, unknown> {
  const parsed = pluginManifest({ ...rawManifest });
  return {
    ...(parsed.name === undefined ? {} : { name: parsed.name }),
    ...(parsed.version === undefined ? {} : { version: parsed.version }),
    ...(parsed.description === undefined
      ? {}
      : { description: parsed.description }),
    ...(parsed.homepage === undefined ? {} : { homepage: parsed.homepage }),
    ...(parsed.author === undefined ? {} : { author: parsed.author }),
    ...paths.manifest,
  };
}

function withinRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function copyableRuntimePath(path: string, paths: ComponentPaths): boolean {
  if (withinRoot(path, 'docs')) return true;
  if (RUNTIME_SUPPORT_ROOTS.some((root) => withinRoot(path, root))) return true;
  return MANIFEST_PATH_KEYS.some((key) =>
    paths.roots[key].some((root) => withinRoot(path, root)),
  );
}

function componentMarkdownPath(path: string, paths: ComponentPaths): boolean {
  return (
    path.toLowerCase().endsWith('.md') &&
    MANIFEST_PATH_KEYS.some((key) =>
      paths.roots[key].some((root) => withinRoot(path, root)),
    )
  );
}

function validateComponentFrontmatter(
  pluginKey: string,
  path: string,
  content: Buffer,
): void {
  let markdown: string;
  try {
    markdown = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    throw new Error(
      `plugin "${pluginKey}" component "${path}" frontmatter is invalid UTF-8`,
    );
  }
  if (!markdown.startsWith('---\n') && !markdown.startsWith('---\r\n')) {
    return;
  }
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const source = match?.[1];
  if (source === undefined) {
    throw new Error(
      `plugin "${pluginKey}" component "${path}" frontmatter is invalid`,
    );
  }
  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes > MARKETPLACE_COMPONENT_FRONTMATTER_MAX_BYTES) {
    throw new Error(
      `plugin "${pluginKey}" component "${path}" frontmatter exceeds ${String(MARKETPLACE_COMPONENT_FRONTMATTER_MAX_BYTES)} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(source, { schema: yaml.JSON_SCHEMA, json: true });
  } catch {
    throw new Error(
      `plugin "${pluginKey}" component "${path}" frontmatter is invalid`,
    );
  }
  if (parsed === undefined || parsed === null) return;
  if (!isRecord(parsed)) {
    throw new Error(
      `plugin "${pluginKey}" component "${path}" frontmatter is invalid`,
    );
  }
  for (const key of Object.keys(parsed)) {
    if (!SAFE_COMPONENT_FRONTMATTER_KEYS.has(key)) {
      throw new Error(
        `plugin "${pluginKey}" component "${path}" frontmatter key "${key}" is not allowed`,
      );
    }
  }
}

function parseRawManifest(
  input: BuildMarketplacePluginArtifactsInput,
): Record<string, unknown> {
  const bytes = input.files.get(
    input.format === 'codex'
      ? '.codex-plugin/plugin.json'
      : '.claude-plugin/plugin.json',
  );
  if (bytes === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`plugin "${input.pluginKey}" has invalid plugin.json`);
  }
  if (!isRecord(value)) {
    throw new Error(
      `plugin "${input.pluginKey}" plugin.json must be an object`,
    );
  }
  return value;
}

const COMPONENT_KEYS = [
  'skills',
  'commands',
  'agents',
  'apps',
  'hooks',
  'mcpServers',
  'lspServers',
] as const;

/** Resolve the provider's marketplace authority rules before reading its tree. */
export function resolveMarketplacePluginManifest(
  input: BuildMarketplacePluginArtifactsInput,
): Readonly<Record<string, unknown>> {
  if (input.resolvedManifest !== undefined) return input.resolvedManifest;
  const local = parseRawManifest(input);
  const marketplace = input.marketplaceManifest ?? {};
  if (input.strict === false) {
    if (COMPONENT_KEYS.some((key) => local[key] !== undefined)) {
      throw new Error(
        `plugin "${input.pluginKey}" uses strict: false but plugin.json also declares components`,
      );
    }
    return { ...fallbackManifest(input), ...marketplace };
  }
  const merged: Record<string, unknown> = {
    ...(Object.keys(local).length === 0 ? fallbackManifest(input) : {}),
    ...marketplace,
    ...local,
  };
  for (const key of COMPONENT_KEYS) {
    const extra = marketplace[key];
    const own = local[key];
    if (extra === undefined || own === undefined) continue;
    const extraPaths = stringOrStringArray(extra);
    const ownPaths = stringOrStringArray(own);
    if (extraPaths !== undefined && ownPaths !== undefined) {
      merged[key] = [
        ...new Set([
          ...(typeof ownPaths === 'string' ? [ownPaths] : ownPaths),
          ...(typeof extraPaths === 'string' ? [extraPaths] : extraPaths),
        ]),
      ];
    } else if (isRecord(extra) && isRecord(own)) {
      merged[key] = { ...extra, ...own };
    } else {
      throw new Error(
        `plugin "${input.pluginKey}" cannot merge marketplace and plugin.json ${key} declarations with different forms`,
      );
    }
  }
  return merged;
}

/** Keep preflight, inventory, and projection scoped to the same declarations. */
export function marketplacePluginSubtreeFilter(
  pluginKey: string,
  rawManifest: Readonly<Record<string, unknown>>,
): (path: string) => boolean {
  const paths = componentPaths(pluginKey, rawManifest);
  const inventoryPaths = [
    ...referencedConfigPaths(pluginKey, 'apps', rawManifest.apps ?? 'apps'),
    DEFAULT_MCP_CONFIG_PATH,
    DEFAULT_LSP_CONFIG_PATH,
    ...referencedConfigPaths(pluginKey, 'mcpServers', rawManifest.mcpServers),
    ...referencedConfigPaths(pluginKey, 'lspServers', rawManifest.lspServers),
    ...referencedConfigPaths(pluginKey, 'hooks', rawManifest.hooks),
  ];
  return (path) =>
    path === '.claude-plugin/plugin.json' ||
    path === '.codex-plugin/plugin.json' ||
    copyableRuntimePath(path, paths) ||
    hookPath(path) ||
    inventoryPaths.some((root) => withinRoot(path, root));
}

export const MARKETPLACE_REVISION_IDENTITY_VERSION = 2;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (!isRecord(value)) {
    throw new Error('Marketplace revision identity contains an invalid value');
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`;
}

function hashProjectionIdentity(input: {
  pluginKey: string;
  artifacts: CuratedPluginTreeArtifacts;
  hooksStripped: boolean;
  flags: MarketplacePluginArtifacts['flags'];
}): string {
  return createHash('sha256')
    .update(
      `marketplace-plugin-revision:v${String(MARKETPLACE_REVISION_IDENTITY_VERSION)}\0`,
    )
    .update(
      canonicalJson({
        pluginKey: input.pluginKey,
        capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
        memberInventory: input.artifacts.memberInventory,
        claudeTreeManifest: input.artifacts.claudeTree.entries,
        codexProjectionManifest: input.artifacts.codexTree.entries,
        providerSupport: { claude: true, codex: true },
        cloudCapabilities: {
          ...input.flags,
          hooksStripped: input.hooksStripped,
        },
      }),
      'utf8',
    )
    .digest('hex');
}

function assertBundleSafeArtifacts(
  pluginKey: string,
  artifacts: CuratedPluginTreeArtifacts,
): void {
  const errors = validateCapabilityBundle({
    version: 1,
    instructions: [],
    skills: [],
    mcpServers: [],
    fileTrees: [
      {
        root: `plugins/claude/${pluginKey}`,
        entries: artifacts.claudeTree.entries,
      },
      {
        root: `plugins/codex/${pluginKey}`,
        entries: artifacts.codexTree.entries,
      },
    ],
    provenance: {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
      resolved: [],
    },
    warnings: [],
  });
  if (errors.length > 0) {
    throw new Error(
      `marketplace plugin "${pluginKey}" is not bundle-safe: ${errors.join('; ')}`,
    );
  }
}

/** Validate, strip executable hooks, project, cap, hash, and assemble blobs. */
export function buildMarketplacePluginArtifacts(
  input: BuildMarketplacePluginArtifactsInput,
): MarketplacePluginArtifacts {
  const rawManifest = resolveMarketplacePluginManifest(input);
  let harnessCompatibility: HarnessCompatibility | undefined;
  let harnessCompatibilityError: MarketplacePluginArtifacts['harnessCompatibilityError'];
  try {
    harnessCompatibility = sourceCompatibility(input, rawManifest);
  } catch {
    // Derivation is optional. Never retain stale success or fail the item.
    harnessCompatibility = undefined;
    harnessCompatibilityError = 'classification_failed';
  }
  const paths = componentPaths(input.pluginKey, rawManifest);
  const filter = marketplacePluginSubtreeFilter(input.pluginKey, rawManifest);
  for (const key of MANIFEST_PATH_KEYS) {
    if (
      rawManifest[key] === undefined ||
      (Array.isArray(rawManifest[key]) && rawManifest[key].length === 0)
    )
      continue;
    for (const root of paths.roots[key]) {
      if (![...input.files.keys()].some((path) => withinRoot(path, root))) {
        throw new Error(
          `plugin "${input.pluginKey}" manifest ${key} path "${root}" contains no files`,
        );
      }
    }
  }
  const hookPaths = new Set(
    referencedConfigPaths(input.pluginKey, 'hooks', rawManifest.hooks),
  );
  const sanitizedManifest: Record<string, unknown> = { ...rawManifest };
  const declaredHooks = Reflect.has(sanitizedManifest, 'hooks');
  Reflect.deleteProperty(sanitizedManifest, 'hooks');
  const files = new Map<string, PluginFileContent>();
  const inventoryFiles = new Map<string, PluginFileContent>();
  let removedHookFile = false;
  for (const [path, content] of input.files) {
    if (!isBundleSafeMarketplacePath(path)) {
      throw new Error(
        `plugin "${input.pluginKey}" contains unsafe path "${path}"`,
      );
    }
    if (!filter(path)) continue;
    if (hookPath(path) || hookPaths.has(path)) {
      removedHookFile = true;
      // The inventory sees only a hooks file's Mod declaration, so settings
      // hooks stay out of it as before; `files` never contains hooks.
      const modulesOnly = modulesOnlyHooksFile(content);
      if (modulesOnly !== null) inventoryFiles.set(path, modulesOnly);
      continue;
    }
    inventoryFiles.set(path, content);
    if (
      path === '.claude-plugin/plugin.json' ||
      !copyableRuntimePath(path, paths)
    ) {
      continue;
    }
    if (componentMarkdownPath(path, paths)) {
      validateComponentFrontmatter(input.pluginKey, path, content);
    }
    files.set(path, content);
  }
  // Inventory keeps file references to hooks so it can find Mods there; an
  // inline hooks object holds settings hooks only and stays out.
  const inventoryManifest = pluginManifest(
    typeof rawManifest.hooks === 'string' || Array.isArray(rawManifest.hooks)
      ? { ...sanitizedManifest, hooks: rawManifest.hooks }
      : sanitizedManifest,
  );
  const mcpPaths = new Set([
    DEFAULT_MCP_CONFIG_PATH,
    ...referencedConfigPaths(
      input.pluginKey,
      'mcpServers',
      sanitizedManifest.mcpServers,
    ),
  ]);
  const lspPaths = new Set([
    DEFAULT_LSP_CONFIG_PATH,
    ...referencedConfigPaths(
      input.pluginKey,
      'lspServers',
      sanitizedManifest.lspServers,
    ),
  ]);
  const runtime = runtimeManifest(sanitizedManifest, paths);
  for (const path of mcpPaths) files.delete(path);
  for (const path of lspPaths) files.delete(path);
  files.set('.claude-plugin/plugin.json', renderManifest(runtime));
  const manifest = pluginManifest(runtime);
  const artifacts = buildPluginTreeArtifacts({
    pluginKey: input.pluginKey,
    categories: input.categories,
    manifest,
    rawManifest: runtime,
    files,
    inventoryManifest,
    inventoryFiles,
    errorSubject: `marketplace plugin "${input.pluginKey}"`,
  });
  assertBundleSafeArtifacts(input.pluginKey, artifacts);
  const inventory = artifacts.memberInventory;
  const executable =
    inventory.skills.length +
    inventory.commands.length +
    inventory.agents.length;
  const hooksStripped = declaredHooks || removedHookFile;
  const flags = {
    hasSkills: inventory.skills.length > 0,
    hasCommands: inventory.commands.length > 0,
    hasAgents: inventory.agents.length > 0,
    mcpOnly: inventory.mcpServers.length > 0 && executable === 0,
  };
  return {
    harnessCompatibility,
    harnessCompatibilityError,
    artifacts,
    listing: extractListingMetadata(rawManifest, input.files, [
      ...artifacts.claudeTree.entries,
      ...artifacts.codexTree.entries,
    ]),
    contentHash: hashProjectionIdentity({
      pluginKey: input.pluginKey,
      artifacts,
      hooksStripped,
      flags,
    }),
    hooksStripped,
    flags,
  };
}
