import { isPortableCapabilityBundlePathSegment } from '@canopy/protocol/capability-bundle';

interface RelativePluginSource {
  type: 'relative';
  path: string;
}

interface GitHubPluginSource {
  type: 'github';
  source: string;
  ref?: string;
}

interface UnsupportedPluginSource {
  type: 'unsupported';
  sourceType: string;
}

export type MarketplacePluginSource =
  | RelativePluginSource
  | GitHubPluginSource
  | UnsupportedPluginSource;

export interface ParsedMarketplacePlugin {
  key: string;
  name: string;
  description: string;
  version: string | null;
  author: Readonly<Record<string, unknown>> | null;
  categories: string[];
  source: MarketplacePluginSource;
  validationError: string | null;
  marketplaceManifest?: Readonly<Record<string, unknown>>;
  strict?: boolean;
  format?: 'claude' | 'codex';
  /** Present only for an agent-skills repository synthesized in memory. */
  agentSkillDirectory?: string;
  /** Set when the synthesized skill root is the whole repository. */
  agentSkillRepositoryRoot?: boolean;
}

export interface ParsedMarketplaceManifest {
  name: string | null;
  description: string | null;
  plugins: ParsedMarketplacePlugin[];
}

export class MarketplaceManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceManifestError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSafeMarketplacePath(path: string): boolean {
  if (
    path.length === 0 ||
    path.length > 512 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0')
  ) {
    return false;
  }
  const segments = path.split('/');
  return segments.every(
    (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
  );
}

function relativeSource(value: string): RelativePluginSource {
  // `./` names the marketplace repository root. Preserve that root as the
  // internal `.` sentinel used by the GitHub subtree reader instead of
  // normalizing it to the unsafe empty path.
  const isRepositoryRoot = value === './';
  const normalized = isRepositoryRoot
    ? '.'
    : value.replace(/^\.\//, '').replace(/\/$/, '');
  if (!isRepositoryRoot && !isSafeMarketplacePath(normalized)) {
    throw new MarketplaceManifestError(
      `Plugin source path "${value}" is not a safe relative path`,
    );
  }
  return { type: 'relative', path: normalized };
}

function parsePluginSource(
  value: unknown,
  format: 'claude' | 'codex',
): MarketplacePluginSource {
  if (typeof value === 'string') return relativeSource(value);
  if (!isRecord(value) || typeof value.source !== 'string') {
    throw new MarketplaceManifestError('Plugin source is missing or invalid');
  }
  if (
    format === 'codex' &&
    value.source === 'local' &&
    typeof value.path === 'string'
  ) {
    return relativeSource(value.path);
  }
  if (value.source !== 'github') {
    return { type: 'unsupported', sourceType: value.source };
  }
  const repository =
    typeof value.repo === 'string'
      ? value.repo
      : typeof value.url === 'string'
        ? value.url
        : null;
  if (repository === null || repository.trim().length === 0) {
    throw new MarketplaceManifestError(
      'GitHub plugin source requires repo or url',
    );
  }
  const ref =
    typeof value.commit === 'string' && value.commit.length > 0
      ? value.commit
      : typeof value.ref === 'string' && value.ref.length > 0
        ? value.ref
        : typeof value.sha === 'string' && value.sha.length > 0
          ? value.sha
          : undefined;
  return {
    type: 'github',
    source: repository.trim(),
    ...(ref === undefined ? {} : { ref }),
  };
}

function optionalString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function categories(entry: Record<string, unknown>): string[] {
  if (typeof entry.category === 'string') return [entry.category];
  if (
    Array.isArray(entry.categories) &&
    entry.categories.every((value) => typeof value === 'string')
  ) {
    return [...entry.categories];
  }
  return [];
}

interface ParsedPluginDraft extends Omit<ParsedMarketplacePlugin, 'key'> {
  candidateKey: string;
}

function parsePlugin(
  value: unknown,
  index: number,
  format: 'claude' | 'codex',
): ParsedPluginDraft {
  if (!isRecord(value)) {
    throw new MarketplaceManifestError(
      `Plugin at index ${String(index)} must be an object`,
    );
  }
  const candidateKey = typeof value.name === 'string' ? value.name.trim() : '';
  const portable = isPortableCapabilityBundlePathSegment(candidateKey);
  const withinLengthCap = candidateKey.length <= 128;
  const validationError =
    portable && withinLengthCap
      ? null
      : `Plugin at index ${String(index)} has an invalid portable plugin key`;
  if (value.strict !== undefined && typeof value.strict !== 'boolean') {
    throw new MarketplaceManifestError('Plugin strict must be a boolean');
  }
  const marketplaceManifest = Object.fromEntries(
    [
      'name',
      'description',
      'version',
      'author',
      'homepage',
      'interface',
      'logo',
      'logoUrl',
      'license',
      'skills',
      'commands',
      'agents',
      'apps',
      'hooks',
      'mcpServers',
      'lspServers',
    ]
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
  return {
    candidateKey,
    name: candidateKey.slice(0, 128) || `Invalid plugin ${String(index + 1)}`,
    description: optionalString(value.description, 50_000) ?? '',
    version: optionalString(value.version, 64),
    author: isRecord(value.author) ? { ...value.author } : null,
    categories: categories(value),
    source: parsePluginSource(value.source, format),
    validationError,
    marketplaceManifest,
    ...(typeof value.strict === 'boolean' ? { strict: value.strict } : {}),
  };
}

function parsePluginDraft(
  value: unknown,
  index: number,
  format: 'claude' | 'codex',
): ParsedPluginDraft {
  try {
    return parsePlugin(value, index, format);
  } catch (error) {
    const entry = isRecord(value) ? value : {};
    const candidateKey =
      typeof entry.name === 'string' ? entry.name.trim() : '';
    const detail = error instanceof Error ? error.message : String(error);
    return {
      candidateKey,
      name: candidateKey.slice(0, 128) || `Invalid plugin ${String(index + 1)}`,
      description: optionalString(entry.description, 50_000) ?? '',
      version: optionalString(entry.version, 64),
      author: isRecord(entry.author) ? { ...entry.author } : null,
      categories: categories(entry),
      source: { type: 'unsupported', sourceType: 'invalid' },
      validationError: `Plugin at index ${String(index)}: ${detail}`,
    };
  }
}

function invalidPluginKey(index: number, used: Set<string>): string {
  const base = `__invalid-plugin-${String(index + 1)}`;
  let key = base;
  for (let suffix = 2; used.has(key.toLowerCase()); suffix += 1) {
    key = `${base}-${String(suffix)}`;
  }
  used.add(key.toLowerCase());
  return key;
}

export function parseMarketplaceManifest(
  source: string,
  format: 'claude' | 'codex' = 'claude',
): ParsedMarketplaceManifest {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new MarketplaceManifestError('marketplace.json is not valid JSON');
  }
  if (!isRecord(value) || !Array.isArray(value.plugins)) {
    throw new MarketplaceManifestError(
      'marketplace.json must be an object with a plugins array',
    );
  }
  const rootValue = isRecord(value.metadata)
    ? value.metadata.pluginRoot
    : undefined;
  if (rootValue !== undefined && typeof rootValue !== 'string') {
    throw new MarketplaceManifestError(
      'Marketplace pluginRoot must be a safe relative path',
    );
  }
  const pluginRoot =
    typeof rootValue === 'string' ? relativeSource(rootValue).path : '.';
  const drafts = value.plugins.map((plugin, index) =>
    parsePluginDraft(plugin, index, format),
  );
  for (const draft of drafts) {
    if (draft.source.type === 'relative' && pluginRoot !== '.') {
      try {
        draft.source = relativeSource(
          `./${pluginRoot}${draft.source.path === '.' ? '' : `/${draft.source.path}`}`,
        );
      } catch (error) {
        draft.validationError ??=
          error instanceof Error ? error.message : String(error);
        draft.source = { type: 'unsupported', sourceType: 'invalid' };
      }
    }
  }
  const used = new Set(
    drafts
      .filter((plugin) => plugin.validationError === null)
      .map((plugin) => plugin.candidateKey.toLowerCase()),
  );
  const claimed = new Set<string>();
  const plugins = drafts.map((draft, index): ParsedMarketplacePlugin => {
    const folded = draft.candidateKey.toLowerCase();
    const duplicate = draft.validationError === null && claimed.has(folded);
    if (draft.validationError === null && !duplicate) {
      claimed.add(folded);
      const { candidateKey, ...plugin } = draft;
      return {
        ...plugin,
        key: candidateKey,
        ...(format === 'codex' ? { format } : {}),
      };
    }
    const { candidateKey: _candidateKey, ...plugin } = draft;
    void _candidateKey;
    return {
      ...plugin,
      key: invalidPluginKey(index, used),
      validationError:
        plugin.validationError ??
        `Plugin at index ${String(index)} has a case-insensitive duplicate plugin key`,
    };
  });
  return {
    name: optionalString(value.name, 96),
    description: optionalString(value.description, 50_000),
    plugins,
  };
}
