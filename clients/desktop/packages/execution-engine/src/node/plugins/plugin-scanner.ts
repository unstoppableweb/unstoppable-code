import * as fs from 'fs';
import * as path from 'path';
import type {
  PluginManifest,
  PluginDetails,
  PluginSkillInfo,
  PluginAgentInfo,
  PluginAppInfo,
  PluginCommandInfo,
  PluginHookInfo,
  PluginMcpServerInfo,
  PluginLspServerInfo,
} from '@canopy/execution-engine/types/plugins';
import type { PluginModInfo } from '@canopy/protocol/plugins';
import { parseClaudeJsonFile } from '@canopy/execution-engine/node/plugins/claude-mod-admission';

import { parseFrontmatter } from '@canopy/plugin-interop';
import { canonicalPathInside } from './plugin-members';

/** Shared facet precedence; readers decide whether malformed content is fatal. */
export function readPluginManifest<T>(
  provider: 'claude' | 'codex',
  read: (relativePath: string) => T | null,
): T | null {
  if (provider === 'codex') return read('.codex-plugin/plugin.json');
  return (
    read('.claude-plugin/plugin.json') ?? read('.codex-plugin/plugin.json')
  );
}

function readBytes(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function safeReadText(file: string): string | null {
  return readBytes(file)?.toString('utf8') ?? null;
}

export function readPluginJson(
  file: string,
): (PluginManifestLike & Record<string, unknown>) | null {
  try {
    const value: unknown = JSON.parse(safeReadText(file) ?? '');
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export type PluginManifestKind = 'claude' | 'codex';

/** What one scan knows of the plugin's root, and what it couldn't list. */
interface ScanNotes {
  /** The names in the plugin's root folder, read once. */
  readonly rootNames: ReadonlySet<string>;
  /**
   * Called when a scan meets a part it can't vouch for: one it couldn't read
   * or list, or one some harness's sessions skip. The details then carry
   * `scanGaps`, so no support label says every part loads.
   */
  readonly gap: () => void;
}

const NO_NOTES: ScanNotes = { rootNames: new Set(), gap: () => {} };

const ROOT_APP_CONFIG = '.app.json';

/**
 * Parts Claude Code loads from a plugin that `PluginDetails` has no list for,
 * by default location and by manifest key (its plugin manifest reference).
 * In a Codex plugin these are ordinary folders its skills read.
 */
const UNLISTED_PART_LOCATIONS = [
  'output-styles',
  'workflows',
  'themes',
  'monitors',
  'bin',
];
const UNLISTED_PART_KEYS = [
  'outputStyles',
  'workflows',
  'themes',
  'monitors',
  'experimental',
];

interface ScanPluginDetailsOptions {
  manifestKind?: PluginManifestKind;
}

type PluginManifestLike = PluginManifest & {
  interface?: {
    displayName?: string | null;
    shortDescription?: string | null;
    longDescription?: string | null;
    developerName?: string | null;
    websiteUrl?: string | null;
  } | null;
  shortDescription?: string;
  developerName?: string;
  websiteUrl?: string;
  author?: PluginManifest['author'] | string;
  apps?: string | string[];
};

function isScanOptions(value: unknown): value is ScanPluginDetailsOptions {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'manifestKind' in value
  );
}

function normalizeManifestForScanning(
  manifest: PluginManifestLike | null,
): PluginManifest | null {
  if (!manifest) {
    return null;
  }

  const author =
    typeof manifest.author === 'string'
      ? { name: manifest.author }
      : manifest.author;

  return {
    ...manifest,
    name: manifest.interface?.displayName ?? manifest.name,
    description:
      manifest.shortDescription ??
      manifest.interface?.shortDescription ??
      manifest.description ??
      manifest.interface?.longDescription ??
      undefined,
    author:
      author ??
      ((manifest.developerName ?? manifest.interface?.developerName)
        ? {
            name:
              manifest.developerName ?? manifest.interface?.developerName ?? '',
          }
        : undefined),
    homepage:
      manifest.websiteUrl ??
      manifest.interface?.websiteUrl ??
      manifest.homepage,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : undefined;
}

function normalizePaths(value: unknown, notes: ScanNotes): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  const paths = stringArray(value) ?? [];
  const declared = Array.isArray(value) ? value.length : value ? 1 : 0;
  if (paths.length !== declared) notes.gap();
  return paths;
}

/** Whether the root holds a default location, or the folder it sits in. */
function hasDefault(location: string, notes: ScanNotes): boolean {
  const [name = location] = location.split('/');
  return notes.rootNames.has(name);
}

/**
 * Claude Code loads these parts' default location along with the declared
 * ones; the scan reads only the declared ones, so a default it leaves out is
 * a gap.
 */
function checkDefaultIsDeclared(
  pluginDir: string,
  declared: readonly unknown[],
  location: string,
  notes: ScanNotes,
): void {
  if (
    hasDefault(location, notes) &&
    !declared.some(
      (entry) =>
        typeof entry === 'string' &&
        path.resolve(pluginDir, entry) === path.resolve(pluginDir, location),
    )
  )
    notes.gap();
}

/**
 * Member folders or files, resolved inside the plugin: the declared ones, or
 * the default. One that is there or declared but doesn't resolve is a gap.
 */
function memberRoots(
  pluginDir: string,
  declared: readonly string[],
  location: string,
  notes: ScanNotes,
): string[] {
  const roots = declared.length > 0 ? declared : [location];
  return roots.flatMap((root) => {
    const resolved = canonicalPathInside(
      pluginDir,
      path.resolve(pluginDir, root),
    );
    if (resolved) return [resolved];
    if (declared.length > 0 || hasDefault(location, notes)) notes.gap();
    return [];
  });
}

/**
 * The config records a manifest key declares, which replace the default
 * file's. One that is missing or doesn't parse is a gap.
 */
function pluginConfigs(
  pluginDir: string,
  declared: unknown,
  defaultFile: string,
  notes: ScanNotes,
): Record<string, unknown>[] {
  const read = (file: string | null): Record<string, unknown>[] => {
    const config = file === null ? null : readPluginJson(file);
    return isRecord(config) ? [config] : [];
  };
  if (!declared) {
    const records = read(path.join(pluginDir, defaultFile));
    if (records.length === 0 && hasDefault(defaultFile, notes)) notes.gap();
    return records;
  }
  const entries = [declared].flat();
  checkDefaultIsDeclared(pluginDir, entries, defaultFile, notes);
  if (isRecord(declared)) return [declared];
  return entries.flatMap((entry) => {
    const records =
      typeof entry === 'string'
        ? read(canonicalPathInside(pluginDir, path.resolve(pluginDir, entry)))
        : [];
    if (records.length === 0) notes.gap();
    return records;
  });
}

function readFrontmatter(content: string): Record<string, unknown> {
  return parseFrontmatter(content) ?? {};
}

/** The plugin dir with links resolved: member paths are measured from it. */
function canonicalPluginDir(pluginDir: string): string {
  try {
    return fs.realpathSync(pluginDir);
  } catch {
    return pluginDir;
  }
}

function scanSkills(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes,
): PluginSkillInfo[] {
  const results: PluginSkillInfo[] = [];
  const seen = new Set<string>();
  const realPluginDir = canonicalPluginDir(pluginDir);
  const customPaths = normalizePaths(manifest?.skills, notes);
  if (customPaths.length > 0)
    checkDefaultIsDeclared(pluginDir, customPaths, 'skills', notes);

  // Realpath containment, as the resolver applies: a link anywhere in a
  // declared path must not let the picker list members a session refuses.
  for (const skillsRoot of memberRoots(
    pluginDir,
    customPaths,
    'skills',
    notes,
  )) {
    if (!fs.statSync(skillsRoot).isDirectory()) continue;

    // A declared path is one skill folder when it holds SKILL.md itself, as
    // the compatibility check reads it; otherwise a folder of skill folders.
    const listed = fs.readdirSync(skillsRoot, { withFileTypes: true });
    const direct = listed.some(({ name }) => name === 'SKILL.md');
    const entries = direct
      ? [{ entry: '', realFolder: false }]
      : listed.map((item) => ({
          entry: item.name,
          realFolder: item.isDirectory(),
        }));
    for (const { entry, realFolder } of entries) {
      const skillDir = path.join(skillsRoot, entry);
      // A folder and one of its skills may both be declared.
      if (seen.has(skillDir) || !fs.statSync(skillDir).isDirectory()) continue;
      seen.add(skillDir);

      const skillMd = path.join(skillDir, 'SKILL.md');
      const content = safeReadText(skillMd);
      if (content === null && canonicalPathInside(skillDir, skillMd))
        notes.gap();
      if (!content) continue;
      // Other harnesses' sessions find only real folders inside a skill root
      // (`discoverPluginSkills`), so they may skip this one.
      if (!realFolder) notes.gap();

      const fm = readFrontmatter(content);
      // Use frontmatter name, or fall back to directory name
      // A skill at the plugin root takes the plugin's name, not the folder's.
      const name =
        (typeof fm.name === 'string' && fm.name) ||
        entry ||
        (skillDir === realPluginDir
          ? manifest?.name
          : path.basename(skillDir)) ||
        null;
      if (!name) continue;

      results.push({
        name,
        description: typeof fm.description === 'string' ? fm.description : '',
        path: path.relative(realPluginDir, skillDir),
        ...(typeof fm?.['user-invocable'] === 'boolean'
          ? { userInvocable: fm['user-invocable'] }
          : {}),
      });
    }
  }

  return results;
}

function scanMarkdownDir(
  pluginDir: string,
  defaultSubdir: string,
  manifest: PluginManifest | null,
  manifestKey: 'agents' | 'commands' | 'apps',
  notes: ScanNotes,
): Array<{ name: string; description: string; filePath: string }> {
  const results: Array<{
    name: string;
    description: string;
    filePath: string;
  }> = [];
  const realPluginDir = canonicalPluginDir(pluginDir);
  // Custom paths can be individual files or directories
  const customPaths = normalizePaths(manifest?.[manifestKey], notes);
  for (const dirOrFile of memberRoots(
    pluginDir,
    customPaths,
    defaultSubdir,
    notes,
  )) {
    const stat = fs.statSync(dirOrFile);
    const mdFiles: string[] = [];

    if (stat.isDirectory()) {
      const entries = fs.readdirSync(dirOrFile, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.endsWith('.md')) {
          mdFiles.push(path.join(dirOrFile, entry.name));
          // Sessions read only real files here (`collectMarkdownFiles`).
          if (!entry.isFile()) notes.gap();
        }
      }
    } else if (dirOrFile.endsWith('.md')) {
      mdFiles.push(dirOrFile);
    } else if (path.relative(realPluginDir, dirOrFile) !== ROOT_APP_CONFIG) {
      // `rootApp` records the root app config; nothing lists another file.
      notes.gap();
    }

    for (const mdFile of mdFiles) {
      const content = safeReadText(mdFile);
      if (content === null) notes.gap();
      if (!content) continue;

      const fm = readFrontmatter(content);
      // Use frontmatter name, or fall back to filename without extension
      const name =
        (typeof fm.name === 'string' && fm.name) ||
        path.basename(mdFile, path.extname(mdFile)) ||
        null;
      if (!name) continue;

      results.push({
        name,
        description: typeof fm.description === 'string' ? fm.description : '',
        filePath: path.relative(realPluginDir, mdFile),
      });
    }
  }

  return results;
}

function scanAgents(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes,
): PluginAgentInfo[] {
  return scanMarkdownDir(pluginDir, 'agents', manifest, 'agents', notes);
}

function scanCommands(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes,
): PluginCommandInfo[] {
  return scanMarkdownDir(pluginDir, 'commands', manifest, 'commands', notes);
}

function scanApps(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes,
): PluginAppInfo[] {
  return scanMarkdownDir(pluginDir, 'apps', manifest, 'apps', notes);
}

function flattenHooksConfig(
  config: Record<string, unknown>,
  notes: ScanNotes,
): PluginHookInfo[] {
  const results: PluginHookInfo[] = [];

  // config.hooks is an object keyed by event name, or config itself is
  const hooks = isRecord(config.hooks) ? config.hooks : config;

  for (const [event, entries] of Object.entries(hooks)) {
    if (event === 'modules') continue;
    if (!Array.isArray(entries)) {
      // Without a `hooks` object, the file's other keys (a description) are
      // not events.
      if (hooks === config.hooks) notes.gap();
      continue;
    }
    for (const entry of entries) {
      if (!isRecord(entry)) {
        notes.gap();
        continue;
      }
      const hooksList: unknown[] = Array.isArray(entry.hooks)
        ? entry.hooks
        : [entry];
      for (const hook of hooksList) {
        if (!isRecord(hook)) {
          notes.gap();
          continue;
        }
        const h = hook;
        const e = entry;
        results.push({
          event,
          matcher: typeof e.matcher === 'string' ? e.matcher : undefined,
          hookType: typeof h.type === 'string' ? h.type : 'command',
          ...(typeof h.async === 'boolean' ? { async: h.async } : {}),
          command: typeof h.command === 'string' ? h.command : undefined,
        });
      }
    }
  }

  return results;
}

// Claude Code reads a Mod's `modules` from hooks/hooks.json and also from
// every hooks file path the manifest names; an inline hooks object adds none.
function hooksFileReferences(manifest: PluginManifest | null): string[] {
  return [
    'hooks/hooks.json',
    ...[manifest?.hooks ?? []]
      .flat()
      .filter((entry): entry is string => typeof entry === 'string'),
  ];
}

/** A hooks file read as Claude reads it, so a leading BOM still lists its Mods. */
function readClaudeHooksFile(filePath: string): unknown {
  try {
    const bytes = readBytes(filePath);
    return bytes ? parseClaudeJsonFile(bytes) : null;
  } catch {
    return null;
  }
}

/** Scans only the plugin's hooks config files for declared Mod modules. */
export function scanPluginMods(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes = NO_NOTES,
): PluginModInfo[] {
  const results: PluginModInfo[] = [];
  const realPluginDir = canonicalPluginDir(pluginDir);
  const seen = new Set<string>();

  for (const hooksFileReference of hooksFileReferences(manifest)) {
    const hooksFilePath = canonicalPathInside(
      pluginDir,
      path.resolve(pluginDir, hooksFileReference),
    );
    if (!hooksFilePath || seen.has(hooksFilePath)) continue;
    seen.add(hooksFilePath);

    const config = readClaudeHooksFile(hooksFilePath);
    if (!isRecord(config) || config.modules === undefined) continue;
    const modules: unknown = config.modules;
    if (
      !Array.isArray(modules) ||
      !modules.every((module): module is string => typeof module === 'string')
    ) {
      notes.gap();
      continue;
    }

    const hooksFile = path
      .relative(realPluginDir, hooksFilePath)
      .split(path.sep)
      .join('/');
    for (const module of modules) {
      results.push({ module, hooksFile });
    }
  }

  return results;
}

export function resolveHooks(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes = NO_NOTES,
): PluginHookInfo[] {
  return pluginConfigs(
    pluginDir,
    manifest?.hooks,
    'hooks/hooks.json',
    notes,
  ).flatMap((config) => flattenHooksConfig(config, notes));
}

function extractMcpServers(
  config: Record<string, unknown>,
  notes: ScanNotes,
): PluginMcpServerInfo[] {
  const results: PluginMcpServerInfo[] = [];
  const servers = isRecord(config.mcpServers) ? config.mcpServers : config;

  for (const [name, def] of Object.entries(servers)) {
    if (!isRecord(def)) {
      notes.gap();
      continue;
    }
    const d = def;
    // Harnesses disagree on a server that is turned off.
    if (d.enabled === false) notes.gap();

    // HTTP-type servers use url instead of command
    if (d.type === 'http' && typeof d.url === 'string') {
      if (!d.url.trim()) notes.gap();
      results.push({
        name,
        type: 'http',
        url: d.url,
      });
    } else if (typeof d.command === 'string') {
      if (!d.command.trim()) notes.gap();
      results.push({
        name,
        type: 'command',
        command: d.command,
        args: stringArray(d.args),
      });
    } else {
      // Another transport (SSE), or none named: not listed.
      notes.gap();
    }
  }

  return results;
}

function resolveMcpServers(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes,
): PluginMcpServerInfo[] {
  return pluginConfigs(
    pluginDir,
    manifest?.mcpServers,
    '.mcp.json',
    notes,
  ).flatMap((config) => extractMcpServers(config, notes));
}

function extractLspServers(
  config: Record<string, unknown>,
  notes: ScanNotes,
): PluginLspServerInfo[] {
  const results: PluginLspServerInfo[] = [];

  for (const [name, def] of Object.entries(config)) {
    if (!isRecord(def) || typeof def.command !== 'string') {
      notes.gap();
      continue;
    }
    const d = def;
    const command = def.command;

    let languages: string[] | undefined;
    if (isRecord(d.extensionToLanguage)) {
      languages = Array.from(
        new Set(stringArray(Object.values(d.extensionToLanguage))),
      );
    }

    results.push({
      name,
      command,
      args: stringArray(d.args),
      languages,
    });
  }

  return results;
}

function resolveLspServers(
  pluginDir: string,
  manifest: PluginManifest | null,
  notes: ScanNotes,
): PluginLspServerInfo[] {
  return pluginConfigs(
    pluginDir,
    manifest?.lspServers,
    '.lsp.json',
    notes,
  ).flatMap((config) => extractLspServers(config, notes));
}

export function scanPluginDetails(
  pluginDir: string,
  manifestOrOptions?: PluginManifest | null | ScanPluginDetailsOptions,
  maybeOptions?: ScanPluginDetailsOptions,
): PluginDetails {
  const options = isScanOptions(manifestOrOptions)
    ? manifestOrOptions
    : maybeOptions;
  const kind = options?.manifestKind ?? 'claude';
  const provided = isScanOptions(manifestOrOptions) ? null : manifestOrOptions;
  const manifest = normalizeManifestForScanning(
    provided ??
      readPluginManifest(kind, (relativePath) =>
        readPluginJson(path.join(pluginDir, relativePath)),
      ),
  );
  const details: PluginDetails = {
    skills: [],
    agents: [],
    commands: [],
    apps: [],
    hooks: [],
    mods: [],
    mcpServers: [],
    lspServers: [],
    hasReadme: false,
  };

  let rootNames: string[];
  try {
    rootNames = fs.readdirSync(pluginDir);
  } catch {
    return details;
  }

  let gaps = false;
  const notes: ScanNotes = {
    rootNames: new Set(rootNames),
    gap: () => {
      gaps = true;
    },
  };
  const scanPart = (scan: () => void): void => {
    try {
      scan();
    } catch {
      notes.gap();
    }
  };

  scanPart(() => {
    details.skills = scanSkills(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.agents = scanAgents(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.commands = scanCommands(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.apps = scanApps(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.hooks = resolveHooks(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.mods = scanPluginMods(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.mcpServers = resolveMcpServers(pluginDir, manifest, notes);
  });
  scanPart(() => {
    details.lspServers = resolveLspServers(pluginDir, manifest, notes);
  });
  details.hasReadme = fs.existsSync(path.join(pluginDir, 'README.md'));
  details.rootApp =
    memberRoots(pluginDir, [], ROOT_APP_CONFIG, notes).length > 0;

  // A manifest that doesn't parse, or a skill at the plugin's root, which
  // harnesses disagree on.
  if (
    (!manifest && hasDefault(`.${kind}-plugin`, notes)) ||
    hasDefault('SKILL.md', notes)
  )
    notes.gap();
  if (
    kind === 'claude' &&
    (UNLISTED_PART_LOCATIONS.some((location) => hasDefault(location, notes)) ||
      Object.keys(manifest ?? {}).some((key) =>
        UNLISTED_PART_KEYS.includes(key),
      ))
  )
    notes.gap();
  if (gaps) details.scanGaps = true;

  return details;
}
