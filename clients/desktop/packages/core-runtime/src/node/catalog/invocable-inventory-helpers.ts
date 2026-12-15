import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { isPathInside } from '../path-safety';
import { parseBoundedFrontmatterRecord } from './plugin-read-storage';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

export function parseFrontmatter(
  content: string,
): Record<string, unknown> | null {
  const match = content.match(FRONTMATTER_RE);
  const source = match?.[1];
  if (source === undefined) return null;
  try {
    return parseBoundedFrontmatterRecord(source);
  } catch {
    return null;
  }
}

export function parseFrontmatterAndBody(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = raw.match(FRONTMATTER_RE);
  const source = match?.[1];
  if (source === undefined || match === null) {
    return { frontmatter: {}, body: raw };
  }
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed = parseBoundedFrontmatterRecord(source);
    if (parsed) frontmatter = parsed;
  } catch {
    // Preserve body-stripping behavior for malformed metadata.
  }
  return {
    frontmatter,
    body: raw.slice(match[0].length).replace(/^\r?\n/, ''),
  };
}

export function parseClaudeJsonFile(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

export function claudeMarketplaceNames(marketplace: {
  readonly id: string;
  readonly name?: string;
  readonly providerStatus?: {
    readonly claude?: { readonly marketplaceName?: string };
  };
}): string[] {
  const names = [
    marketplace.providerStatus?.claude?.marketplaceName,
    marketplace.id,
    marketplace.name,
  ];
  return Array.from(
    new Set(names.filter((name): name is string => Boolean(name))),
  );
}

function readClaudePolicyFile(file: string): unknown {
  try {
    return parseClaudeJsonFile(fs.readFileSync(file));
  } catch {
    return undefined;
  }
}

export function readClaudeDisabledInstalledPlugins(
  claudeConfigDir: string,
): string[] {
  const installedFile = readClaudePolicyFile(
    path.join(claudeConfigDir, 'plugins', 'installed_plugins.json'),
  );
  const settingsFile = readClaudePolicyFile(
    path.join(claudeConfigDir, 'settings.json'),
  );
  const installed =
    isRecord(installedFile) && isRecord(installedFile.plugins)
      ? installedFile.plugins
      : undefined;
  const settings =
    isRecord(settingsFile) && isRecord(settingsFile.enabledPlugins)
      ? settingsFile.enabledPlugins
      : {};
  return Object.entries(installed ?? {}).flatMap(([id, entry]) => {
    const candidates = Array.isArray(entry) ? entry : [entry];
    return settings[id] === false &&
      candidates.some(
        (candidate) =>
          isRecord(candidate) &&
          candidate.scope !== 'project' &&
          candidate.scope !== 'local',
      )
      ? [id]
      : [];
  });
}

export function getSkillSourceDirectoryName(
  sourceId: string,
  platform: NodeJS.Platform | null,
): string {
  if (platform !== 'win32') return sourceId;
  const escaped = Array.from(sourceId, (character) => {
    const codePoint = character.charCodeAt(0);
    return codePoint < 32 || '%<>:"/\\|?*'.includes(character)
      ? `%${codePoint.toString(16).toUpperCase().padStart(2, '0')}`
      : character;
  }).join('');
  return escaped.replace(/[. ]+$/, (value) =>
    Array.from(
      value,
      (character) =>
        `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ).join(''),
  );
}

function sanitizeKebab(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function withCounterSuffix(
  candidate: string,
  counter: number,
  maxLength: number,
): string {
  const suffix = `-${String(counter)}`;
  const maxBaseLength = maxLength - suffix.length;
  const truncated = candidate.slice(0, maxBaseLength).replace(/-+$/g, '');
  return `${truncated || 'skill'}${suffix}`;
}

export function createGeneratedSkillName(
  sourceName: string,
  usedNames: Set<string>,
): string {
  const maxLength = 64;
  const base = sanitizeKebab(sourceName) || 'skill';
  let resolved = base.slice(0, maxLength).replace(/-+$/g, '');
  if (!resolved) resolved = 'skill';
  let counter = 2;
  while (usedNames.has(resolved)) {
    resolved = withCounterSuffix(base, counter, maxLength);
    counter += 1;
  }
  usedNames.add(resolved);
  return resolved;
}

export function comparePluginPaths(left: string, right: string): number {
  const a = left.replace(/\\/g, '/');
  const b = right.replace(/\\/g, '/');
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildPluginMemberCodexNames(inventory: {
  readonly skills: readonly { readonly name: string }[];
  readonly commands: readonly {
    readonly name: string;
    readonly filePath: string;
  }[];
  readonly agents: readonly {
    readonly name: string;
    readonly filePath: string;
  }[];
}): {
  readonly skillNames: ReadonlyMap<string, string>;
  readonly commandNames: ReadonlyMap<string, string>;
  readonly agentNames: ReadonlyMap<string, string>;
} {
  const usedNames = new Set<string>();
  const skillNames = new Map<string, string>();
  for (const skill of inventory.skills) {
    usedNames.add(skill.name);
    skillNames.set(skill.name, skill.name);
  }
  const commandNames = new Map<string, string>();
  for (const command of [...inventory.commands].sort((left, right) =>
    comparePluginPaths(left.filePath, right.filePath),
  )) {
    commandNames.set(
      command.name,
      createGeneratedSkillName(command.name, usedNames),
    );
  }
  const agentNames = new Map<string, string>();
  for (const agent of [...inventory.agents].sort((left, right) =>
    comparePluginPaths(left.filePath, right.filePath),
  )) {
    agentNames.set(agent.name, createGeneratedSkillName(agent.name, usedNames));
  }
  return { skillNames, commandNames, agentNames };
}

export interface PluginManifest {
  name?: string;
  version?: string;
  description?: string;
  skills?: string | string[];
  agents?: string | string[];
  commands?: string | string[];
}

export interface ParsedFrontmatter {
  name?: string;
  description?: string;
  'disable-model-invocation'?: boolean;
  'user-invocable'?: boolean;
}

export interface ClaudeSkillSource {
  name: string;
  dirName: string;
  sourceDir: string;
  skillMdPath: string;
  description: string;
  metadata: ParsedFrontmatter;
}

export interface PluginCommandSource {
  name: string;
  description: string;
  filePath: string;
  content: string;
}

function normalizePaths(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return typeof value === 'string' ? [value] : value;
}

const MAX_MARKDOWN_READ_BYTES = 128 * 1024;

function readContainedRegularText(
  root: string,
  file: string,
  maxBytes = MAX_MARKDOWN_READ_BYTES,
): string | null {
  const realFile = canonicalPathInside(root, file);
  if (!realFile) return null;
  try {
    const info = fs.lstatSync(realFile);
    if (!info.isFile() || info.size > maxBytes) return null;
    return fs.readFileSync(realFile, 'utf8');
  } catch {
    return null;
  }
}

function parseMemberMetadata(content: string): ParsedFrontmatter | null {
  const value = parseFrontmatter(content);
  if (!value) return null;
  return {
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(typeof value.description === 'string'
      ? { description: value.description }
      : {}),
    ...(typeof value['disable-model-invocation'] === 'boolean'
      ? { 'disable-model-invocation': value['disable-model-invocation'] }
      : {}),
    ...(typeof value['user-invocable'] === 'boolean'
      ? { 'user-invocable': value['user-invocable'] }
      : {}),
  };
}

export function canonicalPathInside(
  root: string,
  candidate: string,
): string | null {
  try {
    const realRoot = fs.realpathSync(root);
    const realCandidate = fs.realpathSync(candidate);
    return isPathInside(realRoot, realCandidate) ? realCandidate : null;
  } catch {
    return null;
  }
}

function memberRoot(
  pluginPath: string,
  root: string,
): { path: string; stats: fs.Stats } | null {
  const real = canonicalPathInside(pluginPath, root);
  if (!real) return null;
  try {
    return { path: real, stats: fs.statSync(real) };
  } catch {
    return null;
  }
}

function collectMarkdownFiles(dirOrFile: string): string[] {
  if (!fs.existsSync(dirOrFile)) return [];
  const statInfo = fs.statSync(dirOrFile);
  if (statInfo.isFile()) return dirOrFile.endsWith('.md') ? [dirOrFile] : [];
  if (!statInfo.isDirectory()) return [];
  return fs
    .readdirSync(dirOrFile, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => path.join(dirOrFile, entry.name))
    .sort(comparePluginPaths);
}

export function discoverPluginSkills(
  pluginPath: string,
  manifest: PluginManifest | null,
): ClaudeSkillSource[] {
  const configuredRoots = normalizePaths(manifest?.skills);
  const roots =
    configuredRoots.length > 0
      ? configuredRoots.map((relativePath) =>
          path.resolve(pluginPath, relativePath),
        )
      : [path.join(pluginPath, 'skills')];
  const results: ClaudeSkillSource[] = [];
  for (const root of roots) {
    const resolved = memberRoot(pluginPath, root);
    if (!resolved?.stats.isDirectory()) continue;
    const children = fs
      .readdirSync(resolved.path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(resolved.path, entry.name))
      .sort(comparePluginPaths);
    for (const sourceDir of children) {
      const skillMdPath = path.join(sourceDir, 'SKILL.md');
      const content = readContainedRegularText(pluginPath, skillMdPath);
      if (!content) continue;
      const metadata = parseMemberMetadata(content) ?? {};
      results.push({
        name: metadata.name?.trim() || path.basename(sourceDir),
        dirName: path.basename(sourceDir),
        sourceDir,
        skillMdPath,
        description: metadata.description?.trim() ?? '',
        metadata,
      });
    }
  }
  return results.sort((left, right) => left.name.localeCompare(right.name));
}

function discoverPluginMarkdownSources(
  pluginPath: string,
  manifest: PluginManifest | null,
  defaultSubdir: string,
  manifestKey: 'commands' | 'agents',
): string[] {
  const configuredRoots = normalizePaths(manifest?.[manifestKey]);
  const roots =
    configuredRoots.length > 0
      ? configuredRoots.map((relativePath) =>
          path.resolve(pluginPath, relativePath),
        )
      : [path.join(pluginPath, defaultSubdir)];
  const files: string[] = [];
  for (const root of roots) {
    const resolved = memberRoot(pluginPath, root);
    if (resolved) files.push(...collectMarkdownFiles(resolved.path));
  }
  return files.sort(comparePluginPaths);
}

export function discoverPluginCommandSources(
  pluginPath: string,
  manifest: PluginManifest | null,
): PluginCommandSource[] {
  const results: PluginCommandSource[] = [];
  for (const filePath of discoverPluginMarkdownSources(
    pluginPath,
    manifest,
    'commands',
    'commands',
  )) {
    const content = readContainedRegularText(pluginPath, filePath);
    if (!content) continue;
    const frontmatter = parseMemberMetadata(content);
    results.push({
      name:
        frontmatter?.name?.trim() ||
        path.basename(filePath, path.extname(filePath)),
      description: frontmatter?.description?.trim() ?? '',
      filePath,
      content,
    });
  }
  return results;
}

export function discoverPluginMarkdownMembers(
  pluginPath: string,
  manifest: PluginManifest | null,
  memberKind: 'commands' | 'agents',
): Array<{ name: string; description: string; filePath: string }> {
  const results: Array<{
    name: string;
    description: string;
    filePath: string;
  }> = [];
  for (const filePath of discoverPluginMarkdownSources(
    pluginPath,
    manifest,
    memberKind,
    memberKind,
  )) {
    const content = readContainedRegularText(pluginPath, filePath);
    if (!content) continue;
    const frontmatter = parseMemberMetadata(content);
    results.push({
      name:
        frontmatter?.name?.trim() ||
        path.basename(filePath, path.extname(filePath)),
      description: frontmatter?.description?.trim() ?? '',
      filePath,
    });
  }
  return results;
}

export type InheritedCursorOrigin =
  | 'cursor'
  | 'claude'
  | 'codex'
  | 'grok'
  | 'agents'
  | 'cursor-plugin';

export type InheritedCursorCommandOrigin =
  | 'cursor'
  | 'claude'
  | 'cursor-plugin';

export type CursorInvocationSource =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | {
      kind: 'plugin_skill';
      marketplaceId: string;
      pluginName: string;
      memberName: string;
    }
  | {
      kind: 'plugin_command';
      marketplaceId: string;
      pluginName: string;
      memberName: string;
    }
  | {
      kind: 'inherited_skill';
      origin: InheritedCursorOrigin;
      name: string;
      plugin?: string;
    }
  | {
      kind: 'inherited_command';
      origin: InheritedCursorCommandOrigin;
      name: string;
      plugin?: string;
    };

const INHERITED_SKILL_ROOT_LABELS: Record<InheritedCursorOrigin, string> = {
  cursor: '~/.cursor/skills',
  claude: '~/.claude/skills',
  codex: '~/.codex/skills',
  grok: '~/.grok/skills',
  agents: '~/.agents/skills',
  'cursor-plugin': '~/.cursor/plugins',
};

const INHERITED_COMMAND_ROOT_LABELS: Record<
  InheritedCursorCommandOrigin,
  string
> = {
  cursor: '~/.cursor/commands',
  claude: '~/.claude/commands',
  'cursor-plugin': '~/.cursor/plugins',
};

export function inheritedCursorRootLabel(
  source:
    | {
        kind: 'inherited_skill';
        origin: InheritedCursorOrigin;
        plugin?: string;
      }
    | {
        kind: 'inherited_command';
        origin: InheritedCursorCommandOrigin;
        plugin?: string;
      },
): string {
  const root =
    source.kind === 'inherited_skill'
      ? INHERITED_SKILL_ROOT_LABELS[source.origin]
      : INHERITED_COMMAND_ROOT_LABELS[source.origin];
  return source.origin === 'cursor-plugin' && source.plugin
    ? `${root}/${source.plugin}`
    : root;
}

export function cursorLoadsPluginMemberKind(
  provider: 'claude' | 'codex',
  kind: 'mcpServers' | 'skills' | 'commands',
): boolean {
  return kind !== 'commands' || provider === 'claude';
}

const CURSOR_INVOCATION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

function sanitizeCursorInvocationSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
}

export function sortCursorPluginMembers<
  T extends { kind: 'plugin_skill' | 'plugin_command'; name: string },
>(members: readonly T[]): T[] {
  return [...members].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'plugin_skill' ? -1 : 1;
    if (left.name === right.name) return 0;
    return left.name < right.name ? -1 : 1;
  });
}

export function cursorInvocationKey(source: CursorInvocationSource): string {
  switch (source.kind) {
    case 'skill':
      return `skill\u0000${source.sourceId}\u0000${source.skillName}`;
    case 'plugin_skill':
    case 'plugin_command':
      return `${source.kind}\u0000${source.marketplaceId}\u0000${source.pluginName}\u0000${source.memberName}`;
    case 'inherited_skill':
    case 'inherited_command':
      return `${source.kind}\u0000${source.origin}\u0000${source.plugin ?? ''}\u0000${source.name}`;
  }
}

function baseCursorId(source: CursorInvocationSource): string {
  if (source.kind === 'skill') {
    return sanitizeCursorInvocationSegment(source.skillName) || 'skill';
  }
  if (
    source.kind === 'inherited_skill' ||
    source.kind === 'inherited_command'
  ) {
    return (
      sanitizeCursorInvocationSegment(source.name) ||
      (source.kind === 'inherited_skill' ? 'skill' : 'command')
    );
  }
  const plugin = sanitizeCursorInvocationSegment(source.pluginName);
  const member = sanitizeCursorInvocationSegment(source.memberName);
  const joined = [plugin, member].filter((part) => part.length > 0).join('-');
  if (joined.length > 0) return joined;
  return source.kind === 'plugin_skill' ? 'skill' : 'command';
}

export function assignCursorInvocationIds(
  sources: readonly CursorInvocationSource[],
): Map<string, string> {
  const used = new Map<string, number>();
  const ids = new Map<string, string>();
  for (const source of sources) {
    const key = cursorInvocationKey(source);
    if (ids.has(key)) continue;
    const base = baseCursorId(source);
    let id = base;
    let counter = used.get(base) ?? 0;
    while (counter > 0 && used.has(id)) {
      id = `${base}-${counter}`;
      counter += 1;
    }
    if (counter === 0) {
      used.set(base, 1);
    } else {
      used.set(base, counter);
      used.set(id, 1);
    }
    ids.set(key, id);
  }
  return ids;
}

export interface InheritedCursorRoots {
  userHome: string;
  claudeConfigDir: string;
  codexHome: string;
}

export interface InheritedCursorSkill {
  origin: InheritedCursorOrigin;
  plugin?: string;
  name: string;
  sourceDir: string;
  description: string;
  userInvocable: boolean;
}

export interface InheritedCursorCommand {
  origin: InheritedCursorCommandOrigin;
  plugin?: string;
  name: string;
  markdown: string;
  description: string;
}

export interface InheritedCursorSkipped {
  label: string;
  reason: string;
}

export interface InheritedCursorCapabilities {
  skills: InheritedCursorSkill[];
  commands: InheritedCursorCommand[];
  skipped: InheritedCursorSkipped[];
  fingerprint: string;
}

const HIDDEN_CODEX_BUILTIN_SKILLS = new Set([
  'imagegen',
  'openai-docs',
  'opneai-docs',
  'plugin-creator',
  'skill-creator',
  'skill-installer',
]);

const PLUGIN_MANIFESTS = [
  '.cursor-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  'plugin.json',
];

type FingerprintRow = readonly [
  kind: 'skill' | 'command',
  origin: string,
  plugin: string,
  name: string,
  path: string,
  size: number,
  mtimeMs: number,
];

function fingerprintOf(rows: readonly FingerprintRow[]): string {
  const hash = createHash('sha256');
  const lines = rows.map((row) => row.join('\u0000')).sort();
  for (const line of lines) hash.update(line).update('\n');
  return hash.digest('hex');
}

export function emptyInheritedCursorCapabilities(): InheritedCursorCapabilities {
  return {
    skills: [],
    commands: [],
    skipped: [],
    fingerprint: fingerprintOf([]),
  };
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_INHERITED_MANIFEST_BYTES = 512 * 1024;

function firstHeading(markdown: string): string | null {
  const match = /^#\s+(.+?)\s*$/m.exec(markdown);
  return match ? match[1] : null;
}

interface InheritedCollector {
  skills: InheritedCursorSkill[];
  commands: InheritedCursorCommand[];
  skipped: InheritedCursorSkipped[];
  rows: FingerprintRow[];
  seenDirs: Set<string>;
  seenFiles: Set<string>;
}

interface SkillRootSpec {
  dir: string;
  origin: InheritedCursorOrigin;
  plugin?: string;
  rootLabel: string;
  within?: string;
}

interface CommandRootSpec {
  dir: string;
  origin: InheritedCursorCommandOrigin;
  plugin?: string;
  rootLabel: string;
  within?: string;
}

async function listSortedEntries(
  dir: string,
  label: string,
  skipped: InheritedCursorSkipped[],
): Promise<Dirent[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
  } catch (error) {
    if (!isEnoent(error)) {
      skipped.push({
        label,
        reason: `could not be read: ${describeError(error)}`,
      });
    }
    return [];
  }
}

const OUTSIDE_PLUGIN = 'leads outside its plugin';

async function collectSkillEntry(
  collector: InheritedCollector,
  root: SkillRootSpec,
  name: string,
): Promise<void> {
  const { skills, skipped, rows, seenDirs } = collector;
  const label = `${root.rootLabel}/${name}`;
  let sourceDir: string;
  try {
    sourceDir = await realpath(path.join(root.dir, name));
    if (!(await lstat(sourceDir)).isDirectory()) return;
  } catch (error) {
    skipped.push({
      label,
      reason: `could not be resolved: ${describeError(error)}`,
    });
    return;
  }
  if (root.within !== undefined && !isPathInside(root.within, sourceDir)) {
    skipped.push({ label, reason: OUTSIDE_PLUGIN });
    return;
  }
  if (seenDirs.has(sourceDir)) return;
  const skillMd = path.join(sourceDir, 'SKILL.md');
  let info: Stats;
  try {
    info = await lstat(skillMd);
  } catch (error) {
    if (!isEnoent(error)) {
      skipped.push({
        label,
        reason: `SKILL.md could not be read: ${describeError(error)}`,
      });
    }
    return;
  }
  if (!info.isFile()) {
    skipped.push({ label, reason: 'SKILL.md is not a regular file' });
    return;
  }
  if (info.size > MAX_MARKDOWN_READ_BYTES) {
    skipped.push({ label, reason: 'SKILL.md exceeds size limit' });
    return;
  }
  if (
    !CURSOR_INVOCATION_ID_PATTERN.test(sanitizeCursorInvocationSegment(name))
  ) {
    skipped.push({
      label,
      reason: 'its name cannot be used as a Cursor skill id',
    });
    return;
  }
  let content: string;
  try {
    content = await readFile(skillMd, 'utf8');
  } catch (error) {
    skipped.push({
      label,
      reason: `SKILL.md could not be read: ${describeError(error)}`,
    });
    return;
  }
  const { frontmatter } = parseFrontmatterAndBody(content);
  seenDirs.add(sourceDir);
  skills.push({
    origin: root.origin,
    ...(root.plugin !== undefined ? { plugin: root.plugin } : {}),
    name,
    sourceDir,
    description:
      typeof frontmatter.description === 'string'
        ? frontmatter.description.trim()
        : '',
    userInvocable: frontmatter['user-invocable'] !== false,
  });
  rows.push([
    'skill',
    root.origin,
    root.plugin ?? '',
    name,
    sourceDir,
    info.size,
    info.mtimeMs,
  ]);
}

async function collectSkills(
  collector: InheritedCollector,
  root: SkillRootSpec,
): Promise<void> {
  for (const entry of await listSortedEntries(
    root.dir,
    root.rootLabel,
    collector.skipped,
  )) {
    if (entry.name.startsWith('.')) continue;
    if (
      root.origin === 'codex' &&
      HIDDEN_CODEX_BUILTIN_SKILLS.has(entry.name)
    ) {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    await collectSkillEntry(collector, root, entry.name);
  }
}

async function collectCommandFile(
  collector: InheritedCollector,
  root: CommandRootSpec,
  fileName: string,
): Promise<void> {
  const { commands, skipped, rows, seenFiles } = collector;
  if (!fileName.endsWith('.md')) return;
  const name = fileName.slice(0, -'.md'.length);
  const label = `${root.rootLabel}/${name}`;
  const file = path.join(root.dir, fileName);
  if (seenFiles.has(file)) return;
  let info: Stats;
  try {
    info = await stat(file);
  } catch (error) {
    skipped.push({
      label,
      reason: `could not be read: ${describeError(error)}`,
    });
    return;
  }
  if (!info.isFile()) return;
  if (info.size > MAX_MARKDOWN_READ_BYTES) {
    skipped.push({ label, reason: 'command markdown exceeds size limit' });
    return;
  }
  let readTarget = file;
  if (root.within !== undefined) {
    try {
      const realFile = await realpath(file);
      if (!isPathInside(root.within, realFile)) {
        skipped.push({ label, reason: OUTSIDE_PLUGIN });
        return;
      }
      const realInfo = await lstat(realFile);
      if (!realInfo.isFile() || realInfo.size > MAX_MARKDOWN_READ_BYTES) {
        skipped.push({
          label,
          reason: 'command markdown is not a bounded regular file',
        });
        return;
      }
      readTarget = realFile;
    } catch (error) {
      skipped.push({
        label,
        reason: `could not be resolved: ${describeError(error)}`,
      });
      return;
    }
  }
  if (
    !CURSOR_INVOCATION_ID_PATTERN.test(sanitizeCursorInvocationSegment(name))
  ) {
    skipped.push({
      label,
      reason: 'its name cannot be used as a Cursor command id',
    });
    return;
  }
  let markdown: string;
  try {
    markdown = await readFile(readTarget, 'utf8');
  } catch (error) {
    skipped.push({
      label,
      reason: `could not be read: ${describeError(error)}`,
    });
    return;
  }
  seenFiles.add(file);
  commands.push({
    origin: root.origin,
    ...(root.plugin !== undefined ? { plugin: root.plugin } : {}),
    name,
    markdown,
    description: firstHeading(markdown) ?? name,
  });
  rows.push([
    'command',
    root.origin,
    root.plugin ?? '',
    name,
    file,
    info.size,
    info.mtimeMs,
  ]);
}

async function collectCommands(
  collector: InheritedCollector,
  root: CommandRootSpec,
): Promise<void> {
  for (const entry of await listSortedEntries(
    root.dir,
    root.rootLabel,
    collector.skipped,
  )) {
    if (entry.name.startsWith('.')) continue;
    await collectCommandFile(collector, root, entry.name);
  }
}

async function cachedCursorPlugins(
  roots: InheritedCursorRoots,
  skipped: InheritedCursorSkipped[],
): Promise<{ plugin: string; dir: string }[]> {
  const cacheRoot = path.join(roots.userHome, '.cursor', 'plugins', 'cache');
  const found: { plugin: string; dir: string }[] = [];
  for (const marketplace of await listSortedEntries(
    cacheRoot,
    '~/.cursor/plugins',
    skipped,
  )) {
    if (marketplace.name.startsWith('.') || !marketplace.isDirectory()) {
      continue;
    }
    const marketplaceDir = path.join(cacheRoot, marketplace.name);
    for (const plugin of await listSortedEntries(
      marketplaceDir,
      `~/.cursor/plugins/${marketplace.name}`,
      skipped,
    )) {
      if (plugin.name.startsWith('.') || !plugin.isDirectory()) continue;
      const pluginDir = path.join(marketplaceDir, plugin.name);
      const label = `~/.cursor/plugins/${marketplace.name}/${plugin.name}`;
      let newest: { dir: string; completedAt: number } | undefined;
      for (const version of await listSortedEntries(
        pluginDir,
        label,
        skipped,
      )) {
        if (version.name.startsWith('.') || !version.isDirectory()) continue;
        const dir = path.join(pluginDir, version.name);
        try {
          const marker = await stat(path.join(dir, '.cache-complete'));
          if (!newest || marker.mtimeMs > newest.completedAt) {
            newest = { dir, completedAt: marker.mtimeMs };
          }
        } catch (error) {
          if (!isEnoent(error)) {
            skipped.push({
              label,
              reason: `could not be read: ${describeError(error)}`,
            });
          }
        }
      }
      if (newest) {
        found.push({
          plugin: `${marketplace.name}/${plugin.name}`,
          dir: newest.dir,
        });
      }
    }
  }
  return found;
}

async function pluginMemberPaths(
  dir: string,
  label: string,
  skipped: InheritedCursorSkipped[],
): Promise<{ skills: string[]; commands: string[] }> {
  let manifest: Record<string, unknown> = {};
  for (const relative of PLUGIN_MANIFESTS) {
    try {
      const candidate = path.join(dir, relative);
      const realCandidate = await realpath(candidate);
      if (!isPathInside(dir, realCandidate)) {
        skipped.push({
          label,
          reason: `manifest "${relative}" ${OUTSIDE_PLUGIN}`,
        });
        continue;
      }
      const manifestInfo = await lstat(realCandidate);
      if (
        !manifestInfo.isFile() ||
        manifestInfo.size > MAX_INHERITED_MANIFEST_BYTES
      ) {
        skipped.push({
          label,
          reason: `manifest "${relative}" is not a bounded regular file`,
        });
        continue;
      }
      const parsed: unknown = JSON.parse(await readFile(realCandidate, 'utf8'));
      if (isRecord(parsed)) manifest = parsed;
      break;
    } catch {
      // Try the next manifest location.
    }
  }
  const listed = (value: unknown): string[] =>
    typeof value === 'string'
      ? [value]
      : Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string')
        : [];
  const unique = (relatives: string[]): string[] => {
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const relative of relatives) {
      const absolute = path.resolve(dir, relative);
      if (!isPathInside(dir, absolute)) {
        skipped.push({
          label,
          reason: `manifest path "${relative}" ${OUTSIDE_PLUGIN}`,
        });
        continue;
      }
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      paths.push(absolute);
    }
    return paths;
  };
  return {
    skills: unique(['skills', ...listed(manifest.skills)]),
    commands: unique(['commands', ...listed(manifest.commands)]),
  };
}

async function collectSkillsAt(
  collector: InheritedCollector,
  root: Omit<SkillRootSpec, 'dir'>,
  target: string,
): Promise<void> {
  if (root.within !== undefined) {
    try {
      const realTarget = await realpath(target);
      if (!isPathInside(root.within, realTarget)) {
        collector.skipped.push({
          label: root.rootLabel,
          reason: OUTSIDE_PLUGIN,
        });
        return;
      }
    } catch (error) {
      if (!isEnoent(error)) {
        collector.skipped.push({
          label: root.rootLabel,
          reason: `could not be resolved: ${describeError(error)}`,
        });
      }
      return;
    }
  }
  let holdsSkill = false;
  try {
    holdsSkill = (await lstat(path.join(target, 'SKILL.md'))).isFile();
  } catch {
    // Not a skill folder itself; read as a folder of skills.
  }
  if (holdsSkill) {
    await collectSkillEntry(
      collector,
      { ...root, dir: path.dirname(target) },
      path.basename(target),
    );
  } else {
    await collectSkills(collector, { ...root, dir: target });
  }
}

async function collectCommandsAt(
  collector: InheritedCollector,
  root: Omit<CommandRootSpec, 'dir'>,
  target: string,
): Promise<void> {
  if (root.within !== undefined) {
    try {
      const realTarget = await realpath(target);
      if (!isPathInside(root.within, realTarget)) {
        collector.skipped.push({
          label: root.rootLabel,
          reason: OUTSIDE_PLUGIN,
        });
        return;
      }
    } catch (error) {
      if (!isEnoent(error)) {
        collector.skipped.push({
          label: root.rootLabel,
          reason: `could not be resolved: ${describeError(error)}`,
        });
      }
      return;
    }
  }
  let info: Stats;
  try {
    info = await stat(target);
  } catch (error) {
    if (!isEnoent(error)) {
      collector.skipped.push({
        label: root.rootLabel,
        reason: `could not be read: ${describeError(error)}`,
      });
    }
    return;
  }
  if (info.isFile()) {
    await collectCommandFile(
      collector,
      { ...root, dir: path.dirname(target) },
      path.basename(target),
    );
  } else if (info.isDirectory()) {
    await collectCommands(collector, { ...root, dir: target });
  }
}

export async function discoverInheritedCursorCapabilities(
  roots: InheritedCursorRoots,
): Promise<InheritedCursorCapabilities> {
  const collector: InheritedCollector = {
    skills: [],
    commands: [],
    skipped: [],
    rows: [],
    seenDirs: new Set<string>(),
    seenFiles: new Set<string>(),
  };

  const skillRootsList: Array<{ origin: InheritedCursorOrigin; dir: string }> =
    [
      { origin: 'cursor', dir: path.join(roots.userHome, '.cursor', 'skills') },
      { origin: 'claude', dir: path.join(roots.claudeConfigDir, 'skills') },
      { origin: 'codex', dir: path.join(roots.codexHome, 'skills') },
      { origin: 'grok', dir: path.join(roots.userHome, '.grok', 'skills') },
      { origin: 'agents', dir: path.join(roots.userHome, '.agents', 'skills') },
    ];
  for (const root of skillRootsList) {
    await collectSkills(collector, {
      ...root,
      rootLabel: inheritedCursorRootLabel({
        kind: 'inherited_skill',
        origin: root.origin,
      }),
    });
  }

  const commandRootsList: Array<{
    origin: InheritedCursorCommandOrigin;
    dir: string;
  }> = [
    { origin: 'cursor', dir: path.join(roots.userHome, '.cursor', 'commands') },
    { origin: 'claude', dir: path.join(roots.claudeConfigDir, 'commands') },
  ];
  for (const root of commandRootsList) {
    await collectCommands(collector, {
      ...root,
      rootLabel: inheritedCursorRootLabel({
        kind: 'inherited_command',
        origin: root.origin,
      }),
    });
  }

  for (const cached of await cachedCursorPlugins(roots, collector.skipped)) {
    const rootLabel = inheritedCursorRootLabel({
      kind: 'inherited_skill',
      origin: 'cursor-plugin',
      plugin: cached.plugin,
    });
    let within: string;
    try {
      within = await realpath(cached.dir);
    } catch (error) {
      collector.skipped.push({
        label: rootLabel,
        reason: `could not be resolved: ${describeError(error)}`,
      });
      continue;
    }
    const members = await pluginMemberPaths(
      within,
      rootLabel,
      collector.skipped,
    );
    const root = {
      origin: 'cursor-plugin' as const,
      plugin: cached.plugin,
      rootLabel,
      within,
    };
    for (const target of members.skills) {
      await collectSkillsAt(collector, root, target);
    }
    for (const target of members.commands) {
      await collectCommandsAt(collector, root, target);
    }
  }

  return {
    skills: collector.skills,
    commands: collector.commands,
    skipped: collector.skipped,
    fingerprint: fingerprintOf(collector.rows),
  };
}

export interface NormalizedPluginSelections {
  collectionIds: string[];
  skillRefs: Array<{ sourceId: string; skillName: string }>;
  pluginRefs: Array<{ marketplaceId: string; pluginName: string }>;
}

export function normalizePluginSelections(
  input: unknown,
): NormalizedPluginSelections {
  const source = isRecord(input) ? input : {};
  const uniqueStrings = (values: unknown): string[] => {
    if (!Array.isArray(values)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of values) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  };
  const collectionIds = Array.from(
    new Set([
      ...uniqueStrings(source.collectionIds),
      ...uniqueStrings(source.bundleIds),
    ]),
  );
  const skillSeen = new Set<string>();
  const skillRefs: Array<{ sourceId: string; skillName: string }> = [];
  if (Array.isArray(source.skillRefs)) {
    for (const item of source.skillRefs) {
      if (
        !isRecord(item) ||
        typeof item.sourceId !== 'string' ||
        typeof item.skillName !== 'string'
      ) {
        continue;
      }
      const sourceId = item.sourceId.trim();
      const skillName = item.skillName.trim();
      if (!sourceId || !skillName) continue;
      const key = `${sourceId}\u0000${skillName}`;
      if (skillSeen.has(key)) continue;
      skillSeen.add(key);
      skillRefs.push({ sourceId, skillName });
    }
  }
  const pluginSeen = new Set<string>();
  const pluginRefs: Array<{ marketplaceId: string; pluginName: string }> = [];
  if (Array.isArray(source.pluginRefs)) {
    for (const item of source.pluginRefs) {
      if (
        !isRecord(item) ||
        typeof item.marketplaceId !== 'string' ||
        typeof item.pluginName !== 'string'
      ) {
        continue;
      }
      const marketplaceId = item.marketplaceId.trim();
      const pluginName = item.pluginName.trim();
      if (!marketplaceId || !pluginName) continue;
      const key = `${marketplaceId}\u0000${pluginName.toLowerCase()}`;
      if (pluginSeen.has(key)) continue;
      pluginSeen.add(key);
      pluginRefs.push({ marketplaceId, pluginName });
    }
  }
  return { collectionIds, skillRefs, pluginRefs };
}
