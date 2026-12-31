import type { PipelinePackageEnvironmentRequirement } from '../pipelines/package';

export interface SkillDependencyExtractionOptions {
  builtinToolNamespaces?: readonly string[];
  frontmatter?: Record<string, unknown> | null;
}

export type SkillDependency = {
  kind: SkillDependencyKind;
  name: string;
};

export type SkillDependencyKind = 'mcp' | 'plugin';

const MAX_DEPENDENCIES = 20;
const MAX_NAME_LENGTH = 64;

const MCP_TOOL_REF_PATTERN =
  /\bmcp__([A-Za-z0-9][A-Za-z0-9_-]*?)__[A-Za-z0-9]/g;

const MCP_PROSE_THE_PATTERN =
  /\b[Tt]he[ \t]+([A-Z][A-Za-z0-9]*(?:[ \t]+[A-Z][A-Za-z0-9]*){0,3})[ \t]+MCP\b/g;

const MCP_PROSE_SERVER_PATTERN =
  /\b([A-Z][A-Za-z0-9]*(?:[ \t]+[A-Z][A-Za-z0-9]*){0,3})[ \t]+MCP[ \t]+servers?\b/g;

const PLUGIN_BACKTICK_SLASH_PATTERN =
  /`\/([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)`/g;

const PLUGIN_INVOKED_BACKTICK_PATTERN =
  /\b(?:run|runs|running|invoke|invokes|invoking|use|uses|using|call|calls|calling|execute|executes|executing|trigger|triggers|triggering|via)\s+`([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)`/gi;

const PLUGIN_SLASH_PATTERN = /(?:^|\s)\/([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)\b/g;

const PLUGIN_DOLLAR_PATTERN = /`?\$([a-z][a-z0-9-]*):([a-z][a-z0-9-]*)\b/g;

const PROSE_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'this',
  'that',
  'these',
  'those',
  'some',
  'any',
  'every',
  'each',
  'no',
  'all',
  'one',
  'your',
  'my',
  'our',
  'their',
  'its',
  'which',
  'another',
  'other',
  'connect',
  'use',
  'install',
  'configure',
  'enable',
  'add',
  'set',
  'setup',
  'open',
  'run',
  'launch',
  'start',
  'authorize',
  'link',
  'require',
  'requires',
  'needs',
  'need',
]);

const FRONTMATTER_MCP_KEYS = [
  'mcp',
  'mcps',
  'mcp-server',
  'mcp-servers',
  'mcp_servers',
  'mcpServers',
];
const FRONTMATTER_PLUGIN_KEYS = ['plugin', 'plugins'];
const FRONTMATTER_NESTED_KEYS = ['requires', 'dependencies'];

const SERVER_VENDOR_PREFIX = /^claude[-_]ai[-_]/i;

const APP_MANAGED_SERVER_PREFIXES = [
  'appdyn-',
  'appproxy-',
  'appplugin-',
  'canopydyn-',
  'canopyproxy-',
  'canopyplugin-',
];

function builtinToolNamespaceSet(
  namespaces: readonly string[] | undefined,
): Set<string> {
  return new Set(
    [...(namespaces ?? []), 'canopy'].flatMap((namespace) => [
      namespace,
      `${namespace}_app_advisor`,
      `${namespace}_ui`,
      `${namespace}_pipeline_editor`,
    ]),
  );
}

function stripAppManagedServerPrefix(raw: string): string {
  for (const prefix of APP_MANAGED_SERVER_PREFIXES) {
    if (raw.startsWith(prefix)) {
      const withoutPrefix = raw.slice(prefix.length);
      const separatorIndex = withoutPrefix.indexOf('--');
      return separatorIndex > 0
        ? withoutPrefix.slice(0, separatorIndex)
        : withoutPrefix;
    }
  }
  return raw;
}

function humanizeMcpServerName(raw: string): string {
  const withoutVendor = stripAppManagedServerPrefix(raw).replace(
    SERVER_VENDOR_PREFIX,
    '',
  );
  return withoutVendor
    .split(/[-_\s]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function stripLeadingStopwords(phrase: string): string {
  const words = phrase.split(/\s+/);
  let start = 0;
  while (
    start < words.length &&
    PROSE_STOPWORDS.has(words[start].toLowerCase())
  ) {
    start += 1;
  }
  return words.slice(start).join(' ');
}

function collectStringListValue(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.trim() ? [value.trim()] : [];
  }
  if (Array.isArray(value)) {
    const strings: string[] = [];
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim()) {
        strings.push(entry.trim());
      }
    }
    return strings;
  }
  return [];
}

interface FrontmatterDependencyNames {
  mcpNames: string[];
  pluginNames: string[];
}

function collectFrontmatterDependencies(
  frontmatter: Record<string, unknown>,
): FrontmatterDependencyNames {
  const mcpNames: string[] = [];
  const pluginNames: string[] = [];

  const collectFrom = (source: Record<string, unknown>): void => {
    for (const key of FRONTMATTER_MCP_KEYS) {
      mcpNames.push(...collectStringListValue(source[key]));
    }
    for (const key of FRONTMATTER_PLUGIN_KEYS) {
      pluginNames.push(...collectStringListValue(source[key]));
    }
  };

  collectFrom(frontmatter);
  for (const nestedKey of FRONTMATTER_NESTED_KEYS) {
    const nested = frontmatter[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      collectFrom(Object.fromEntries(Object.entries(nested)));
    }
  }

  return { mcpNames, pluginNames };
}

function matchAllCaptures(content: string, pattern: RegExp): string[] {
  const captures: string[] = [];
  pattern.lastIndex = 0;
  let match = pattern.exec(content);
  while (match !== null) {
    const capture = match[1];
    if (capture) captures.push(capture);
    if (match.index === pattern.lastIndex) pattern.lastIndex += 1;
    match = pattern.exec(content);
  }
  pattern.lastIndex = 0;
  return captures;
}

export function extractSkillDependencies(
  rawSkill: string,
  options: SkillDependencyExtractionOptions = {},
): SkillDependency[] {
  if (!rawSkill.trim()) {
    return [];
  }

  const builtinToolNamespaces = builtinToolNamespaceSet(
    options.builtinToolNamespaces,
  );

  const mcpNames: string[] = [];
  const pluginNames: string[] = [];

  for (const server of matchAllCaptures(rawSkill, MCP_TOOL_REF_PATTERN)) {
    if (builtinToolNamespaces.has(server)) {
      continue;
    }
    mcpNames.push(humanizeMcpServerName(server));
  }

  for (const pattern of [MCP_PROSE_THE_PATTERN, MCP_PROSE_SERVER_PATTERN]) {
    for (const phrase of matchAllCaptures(rawSkill, pattern)) {
      const name = stripLeadingStopwords(phrase);
      if (name) {
        mcpNames.push(name);
      }
    }
  }

  for (const pattern of [
    PLUGIN_BACKTICK_SLASH_PATTERN,
    PLUGIN_INVOKED_BACKTICK_PATTERN,
    PLUGIN_SLASH_PATTERN,
    PLUGIN_DOLLAR_PATTERN,
  ]) {
    pluginNames.push(...matchAllCaptures(rawSkill, pattern));
  }

  const frontmatter = options.frontmatter ?? null;
  if (frontmatter) {
    const declared = collectFrontmatterDependencies(frontmatter);
    mcpNames.push(...declared.mcpNames.map(humanizeMcpServerName));
    pluginNames.push(...declared.pluginNames);
  }

  const seen = new Set<string>();
  const dependencies: SkillDependency[] = [];
  const add = (kind: SkillDependencyKind, name: string): void => {
    if (!name || name.length > MAX_NAME_LENGTH) {
      return;
    }
    const dedupeKey = `${kind}:${name.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    dependencies.push({ kind, name });
  };

  for (const name of mcpNames) {
    add('mcp', name);
  }
  for (const name of pluginNames) {
    add('plugin', name);
  }

  return dependencies
    .sort(
      (a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name),
    )
    .slice(0, MAX_DEPENDENCIES);
}

export function parseStoredSkillDependencies(
  value: unknown,
): SkillDependency[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const dependencies: SkillDependency[] = [];
  const entries: unknown[] = value;
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const record: Record<string, unknown> = Object.fromEntries(
      Object.entries(entry),
    );
    const kind = record.kind;
    const rawName = record.name;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (
      (kind === 'mcp' || kind === 'plugin') &&
      name &&
      name.length <= MAX_NAME_LENGTH
    ) {
      dependencies.push({ kind, name });
    }
  }
  return dependencies;
}

export function skillDependenciesToEnvironmentRequirements(
  dependencies: readonly SkillDependency[],
): PipelinePackageEnvironmentRequirement[] {
  const seenIds = new Set<string>();
  return dependencies.flatMap((dependency) => {
    const kind: PipelinePackageEnvironmentRequirement['kind'] =
      dependency.kind === 'mcp' ? 'mcp' : 'runtime';
    const id = `${kind}-${slugifyRequirementName(dependency.name)}`;
    if (seenIds.has(id)) return [];
    seenIds.add(id);
    return {
      id,
      kind,
      displayName: dependency.name,
      required: false,
      affectedSteps: [],
      setupHint:
        dependency.kind === 'mcp'
          ? `Connect the ${dependency.name} MCP server in Settings.`
          : `Install the ${dependency.name} plugin.`,
    };
  });
}

function slugifyRequirementName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'unnamed';
}
