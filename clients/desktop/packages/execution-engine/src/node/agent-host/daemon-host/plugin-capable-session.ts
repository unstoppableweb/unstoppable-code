import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { PLUGIN_CAPABLE_SESSION_MAX_PLUGINS } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import { load, Schema, type State } from 'js-yaml';
import { claudeCollectionChildren } from '../../plugins/claude-mod-admission';
import { CLAUDE_SHELL_LINE } from './claude-skill-shell';
import {
  pluginFreeSession,
  type PluginFreeCanopyRoute,
  type PluginFreeIsolatedSdkOptions,
  type PluginFreeSdkOptions,
  type PluginFreeSdkSettings,
} from './plugin-free-session';
import {
  claudeTurnMcpServers,
  type ClaudeTurnMcpServer,
  type TurnMcpServers,
} from './turn-mcp-servers';

export { PLUGIN_CAPABLE_SESSION_MAX_PLUGINS };

const MAX_PATH_LENGTH = 4096;
const MAX_MANIFEST_BYTES = 64 * 1024;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENTRY_KEYS = ['id', 'path'];

const MANIFEST_METADATA_KEYS = new Set([
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'displayName',
  '$schema',
]);

const MANIFEST_DIR = '.claude-plugin';
const MANIFEST_DIR_FILES: ReadonlySet<string> = new Set([
  'plugin.json',
  'marketplace.json',
  'canopy-display.json',
]);
const PICTURE_FILE = /\.(?:png|jpe?g|gif|webp|svg|ico)$/i;
const DOC_FILE = /^(readme|license|licence|changelog)(\.[a-z0-9]+)?$/i;
const INDEX_FILE = 'index.md';
const NEVER_LOADED_FILES: ReadonlySet<string> = new Set([
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  'package-lock.json',
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'tsconfig.json',
  'uv.lock',
]);
const SERVER_CODE_FILE = /\.(?:[cm]?js|[cm]?ts|py)$/i;
const NEVER_LOADED_DIRS: ReadonlySet<string> = new Set([
  '.codex-plugin',
  '.in_use',
  'assets',
  'dist',
  'docs',
  'examples',
  'lib',
  'mcp',
  'mcp-server',
  'mcp-servers',
  'references',
  'scripts',
  'server',
  'servers',
  'src',
  'tests',
]);
const MCP_PART = 'an MCP server';
const LSP_PART = 'a language server';
const SETTINGS_PART = 'its own Claude settings';
const REFUSED_PARTS: ReadonlyMap<string, string> = new Map([
  ['hooks', 'hooks'],
  ['.mcp.json', MCP_PART],
  ['mcpservers', MCP_PART],
  ['.lsp.json', LSP_PART],
  ['lspservers', LSP_PART],
  ['settings.json', SETTINGS_PART],
  ['settings', SETTINGS_PART],
  ['monitors', 'monitors that run in the background'],
  ['bin', 'programs of its own'],
  ['node_modules', 'installed packages'],
]);

const MAX_COMPONENT_ENTRIES = 2048;
const MAX_COMPONENT_DEPTH = 8;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const MAX_INDEX_BYTES = MAX_MARKDOWN_BYTES;

const INVOCATION_KEYS = [
  'name',
  'description',
  'argument-hint',
  'model',
  'disable-model-invocation',
  'user-invocable',
  'when_to_use',
];
const SKILL_KEYS = [
  ...INVOCATION_KEYS,
  'license',
  'allowed-tools',
  'disallowed-tools',
  'tools',
  'effort',
  'version',
  'metadata',
  'author',
];
const ONLY_LOADED_SKILL_FILE = /^skill\.md$/i;
const SKILL_FILE_KEYS: ReadonlySet<string> = new Set([
  ...SKILL_KEYS,
  'reference',
  'rfc',
]);
const PLUGIN_AGENT_KEYS_CLAUDE_IGNORES = ['permissionMode'];
const FRONTMATTER_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['commands', new Set(SKILL_KEYS)],
  ['skills', SKILL_FILE_KEYS],
  [
    'agents',
    new Set([
      ...INVOCATION_KEYS,
      'tools',
      'color',
      'effort',
      'maxTurns',
      'version',
      ...PLUGIN_AGENT_KEYS_CLAUDE_IGNORES,
      'skills',
    ]),
  ],
  [
    'output-styles',
    new Set(['name', 'description', 'keep-coding-instructions']),
  ],
]);
const NO_TYPES = new Schema({ explicit: [] });
const FRONTMATTER_UNSAFE =
  "the header of one of its files can't be read safely";
const CONTAINS_LINK = 'it contains a link';
const TOO_MANY_FILES = 'it has too many files';
const TOO_DEEP = 'its folders are nested too deep';
const FILE_TOO_LARGE = 'one of its files is too large';
const FILE_UNREADABLE = "one of its files can't be read";
const RUNS_SHELL = 'one of its files runs shell commands when it opens';

const SKILL_HEADER_REFUSED = new Set(['hooks', 'mcpservers', 'permissionmode']);
const SEQUENCE_ITEM_LINE = /^-(?:[ \t]|$)/;

const HEADER_NAME = /^name:[ \t]+(["']?)(.+?)\1[ \t]*$/m;

async function namesIn(
  folder: string,
  own: (file: string) => string | undefined,
): Promise<string[]> {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  }).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const name = own(relative(folder, file).split(sep).join('/'));
    if (name === undefined) continue;
    const header = frontmatterOf(await readFile(file, 'utf8'));
    const given = header && HEADER_NAME.exec(header)?.[2];
    names.push(name, ...(given ? [given] : []));
  }
  return names;
}

export async function pluginSkillNames(folder: string): Promise<string[]> {
  const manifest: unknown = JSON.parse(
    await readFile(join(folder, MANIFEST_DIR, 'plugin.json'), 'utf8'),
  );
  const plugin = isRecord(manifest) ? manifest.name : undefined;
  if (typeof plugin !== 'string') return [];
  const names = await Promise.all([
    namesIn(
      join(folder, 'skills'),
      (file) => /^([^/]+)\/SKILL\.md$/i.exec(file)?.[1],
    ),
    namesIn(join(folder, 'commands'), (file) =>
      /^(.+)\.md$/i.exec(file)?.[1]?.split('/').join(':'),
    ),
  ]);
  return [...new Set(names.flat())].map((name) => `${plugin}:${name}`);
}

export class PluginCapableListRefusedError extends Error {
  constructor(
    readonly reason: string,
    readonly pluginId?: string,
    readonly skill?: string,
  ) {
    super(`The plugin list was refused: ${reason}.`);
    this.name = 'PluginCapableListRefusedError';
  }
}

export interface PluginCapableSdkPlugin {
  readonly type: 'local';
  readonly path: string;
}

export type PluginListUser = 'person' | 'chat' | 'delegate';

export interface ValidatedPluginCapableList {
  readonly plugins: readonly {
    readonly id: string;
    readonly path: string;
  }[];
  readonly digest: string;
}

export type PluginCapableIsolatedSdkOptions = Omit<
  PluginFreeIsolatedSdkOptions,
  'plugins' | 'settings' | 'mcpServers'
> & {
  readonly plugins: PluginCapableSdkPlugin[];
  readonly mcpServers: Record<
    string,
    PluginFreeIsolatedSdkOptions['mcpServers'][string] | ClaudeTurnMcpServer
  >;
  readonly settings: PluginFreeSdkSettings & {
    readonly disableSkillShellExecution: true;
  };
};

export interface ClaudeTurnIsolation {
  readonly tools: {
    isolateSdkOptions(
      options: PluginFreeSdkOptions,
      canopy: PluginFreeCanopyRoute | undefined,
    ): PluginFreeIsolatedSdkOptions | PluginCapableIsolatedSdkOptions;
  };
}

export interface PluginCapableSessionIsolation {
  readonly plugins: ValidatedPluginCapableList;
  readonly tools: {
    isolateSdkOptions(
      options: PluginFreeSdkOptions,
      canopy: PluginFreeCanopyRoute | undefined,
    ): PluginCapableIsolatedSdkOptions;
  };
}

const admitted = new WeakSet<ValidatedPluginCapableList>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const own = Reflect.ownKeys(value)
    .map((key) => (typeof key === 'string' ? key : ''))
    .sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
}

function within(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function refusedOnError<T>(read: Promise<T>, reason: string): Promise<T> {
  return read.catch(() => {
    throw new PluginCapableListRefusedError(reason);
  });
}

function isMissing(error: unknown): boolean {
  return Reflect.get(Object(error), 'code') === 'ENOENT';
}

async function resolvedRoots(
  roots: readonly string[],
  emptyList: boolean,
): Promise<string[]> {
  if (roots.length === 0) throw new PluginCapableListRefusedError('no roots');
  const resolved: string[] = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0'))
      throw new PluginCapableListRefusedError('a root is not absolute');
    const real = await refusedOnError(
      realpath(root).catch((error: unknown) => {
        if (emptyList && isMissing(error)) return null;
        throw error;
      }),
      'a root is unreadable',
    );
    if (real === null) continue;
    const info = await refusedOnError(stat(real), 'a root is unreadable');
    if (!info.isDirectory())
      throw new PluginCapableListRefusedError('a root is not a directory');
    resolved.push(real);
  }
  return resolved;
}

async function checkManifest(
  dir: string,
  usedBy: PluginListUser,
): Promise<void> {
  if (usedBy === 'person') return checkPersonsPluginStartsNoServer(dir);
  await checkManifestFile(dir);
  await checkEntries(dir, usedBy);
}

const startsServer = (name: string): boolean =>
  REFUSED_PARTS.get(name.toLowerCase()) === MCP_PART;

async function checkPersonsPluginStartsNoServer(dir: string): Promise<void> {
  const unreadable = 'a plugin is unreadable';
  const children = claudeCollectionChildren(dir);
  const childDirs = (children ?? []).map((child) => join(dir, child));
  const loadedDirs = new Set([dir, ...childDirs]);
  const entries = await refusedOnError(
    readdir(dir, { recursive: true, withFileTypes: true }),
    unreadable,
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      throw new PluginCapableListRefusedError(CONTAINS_LINK);
    if (
      (!entry.isFile() && !entry.isDirectory()) ||
      (loadedDirs.has(entry.parentPath) && startsServer(entry.name))
    )
      throw new PluginCapableListRefusedError(containsPart(entry.name));
  }
  if (!children) throw new PluginCapableListRefusedError(unreadable);
  const manifest = join(dir, MANIFEST_DIR, 'plugin.json');
  const manifestDirs = (await refusedOnError(isAbsent(manifest), unreadable))
    ? childDirs
    : [dir, ...childDirs];
  for (const each of manifestDirs)
    await checkManifestFile(each, (key) => !startsServer(key));
}

async function isAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}

async function checkManifestFile(
  dir: string,
  maySet: (key: string) => boolean = (key) => MANIFEST_METADATA_KEYS.has(key),
): Promise<void> {
  const manifestDir = join(dir, '.claude-plugin');
  const manifest = join(manifestDir, 'plugin.json');
  const dirInfo = await lstat(manifestDir).catch(() => null);
  const info = await lstat(manifest).catch(() => null);
  if (!dirInfo?.isDirectory() || !info?.isFile())
    throw new PluginCapableListRefusedError('a plugin has no manifest');
  if (info.size > MAX_MANIFEST_BYTES)
    throw new PluginCapableListRefusedError('a plugin manifest is too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifest, 'utf8'));
  } catch {
    throw new PluginCapableListRefusedError('a plugin manifest is unreadable');
  }
  if (!isRecord(parsed))
    throw new PluginCapableListRefusedError(
      'a plugin manifest is not an object',
    );
  for (const key of Object.keys(parsed))
    if (!maySet(key))
      throw new PluginCapableListRefusedError(setsKey('its plugin.json', key));
}

const SHOWN_NAME = /^[\w.-]{1,40}$/;
const ONE_FILE = 'one of its files';
const NOT_CHECKED = "which this app can't check";

function containsPart(name: string): string {
  const part = REFUSED_PARTS.get(name.toLowerCase());
  if (part !== undefined) return `it contains ${part}`;
  return SHOWN_NAME.test(name)
    ? `it contains "${name}", ${NOT_CHECKED}`
    : `it contains a file or folder ${NOT_CHECKED}`;
}

function setsKey(where: string, key: string): string {
  const part = REFUSED_PARTS.get(key.toLowerCase());
  if (part !== undefined) return `it contains ${part}`;
  return SHOWN_NAME.test(key)
    ? `${where} sets "${key}", ${NOT_CHECKED}`
    : `${where} has a setting ${NOT_CHECKED}`;
}

function checkSkillHeader(block: string): void {
  const keys = new Set<string>();
  let first = true;
  for (const raw of block.split('\n')) {
    const line = raw.replace(/\r+$/, '');
    if (line.startsWith('\t'))
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    if (/^ *(#|$)/.test(line)) continue;
    const nested = line.startsWith(' ') || SEQUENCE_ITEM_LINE.test(line);
    if (nested && first)
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    first = false;
    if (nested) continue;
    const key = ROOT_KEY_LINE.exec(line)?.[1];
    if (key === undefined)
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    if (SKILL_HEADER_REFUSED.has(key.toLowerCase().replace(/[^a-z0-9]/g, '')))
      throw new PluginCapableListRefusedError(
        'it sets up hooks, servers or a permission mode',
      );
    keys.add(key);
  }
  const parsed = skillHeaderKeys(block);
  if (parsed.length !== keys.size || parsed.some((key) => !keys.has(key)))
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
}

function skillHeaderKeys(block: string): string[] {
  try {
    return frontmatterKeys(block);
  } catch {
    return frontmatterKeys(quotedAsClaudeRetries(block));
  }
}

function pluginHeaderKeys(block: string): string[] {
  try {
    return frontmatterKeys(block);
  } catch {
    return frontmatterKeys(quotedAsClaudeRetries(block, /^[&*!]/));
  }
}

function quotedAsClaudeRetries(block: string, never = /(?!)/): string {
  return block
    .split(/\r?\n/)
    .map((line) => {
      const [, key, value] = ROOT_VALUE_LINE.exec(line) ?? [];
      return key === undefined ||
        value === undefined ||
        never.test(value) ||
        /^[|>]|^(["']).*\1$/.test(value.trimEnd())
        ? line
        : `${key}: ${JSON.stringify(value.trimEnd())}`;
    })
    .join('\n');
}

async function checkSkillFile(path: string, size: number): Promise<void> {
  if (size > MAX_MARKDOWN_BYTES)
    throw new PluginCapableListRefusedError(FILE_TOO_LARGE);
  const text = await refusedOnError(readFile(path, 'utf8'), FILE_UNREADABLE);
  const block = frontmatterOf(text);
  if (block !== undefined) checkSkillHeader(block);
  if (CLAUDE_SHELL_LINE.test(text))
    throw new PluginCapableListRefusedError(
      'it runs shell commands when it opens',
    );
}

async function checkSkillCopy(dir: string): Promise<void> {
  await checkManifestFile(dir);
  const unreadable = 'a plugin is unreadable';
  const top = await refusedOnError(
    readdir(dir, { withFileTypes: true }),
    unreadable,
  );
  const other = top.find(
    (entry) =>
      !entry.isDirectory() ||
      (entry.name !== MANIFEST_DIR && entry.name !== 'skills'),
  );
  if (other) throw new PluginCapableListRefusedError(containsPart(other.name));
  let files = 0;
  const walk = async (path: string, depth: number): Promise<void> => {
    if (depth > MAX_COMPONENT_DEPTH)
      throw new PluginCapableListRefusedError(TOO_DEEP);
    for (const entry of await refusedOnError(
      readdir(path, { withFileTypes: true }),
      unreadable,
    )) {
      const child = join(path, entry.name);
      const info = await refusedOnError(lstat(child), unreadable);
      if (info.isDirectory()) {
        await walk(child, depth + 1);
        continue;
      }
      if (!info.isFile())
        throw new PluginCapableListRefusedError(CONTAINS_LINK);
      files += 1;
      if (files > MAX_COMPONENT_ENTRIES)
        throw new PluginCapableListRefusedError(TOO_MANY_FILES);
      if (depth === 2 && ONLY_LOADED_SKILL_FILE.test(entry.name))
        await checkSkillFile(child, info.size);
    }
  };
  for (const entry of await refusedOnError(
    readdir(join(dir, 'skills'), { withFileTypes: true }),
    unreadable,
  )) {
    if (!entry.isDirectory())
      throw new PluginCapableListRefusedError(containsPart(entry.name));
    files = 0;
    await walk(join(dir, 'skills', entry.name), 2).catch((error: unknown) => {
      throw error instanceof PluginCapableListRefusedError
        ? new PluginCapableListRefusedError(error.reason, undefined, entry.name)
        : error;
    });
  }
}

async function namingPlugin(id: string, check: Promise<void>): Promise<void> {
  try {
    await check;
  } catch (error) {
    throw error instanceof PluginCapableListRefusedError
      ? new PluginCapableListRefusedError(error.reason, id, error.skill)
      : error;
  }
}

const FENCE = /^---\s*$/;
const PLAIN_FENCE = /^---[ \t]*$/;
const FENCE_MARK = '---';
const ROOT_KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]|$)/;
const ROOT_VALUE_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):[ \t]+(\S.*)$/;
const HIDDEN_BREAK = /\r(?!\n)|(?![\t\n\r])\p{Cc}|[\u2028\u2029\uFEFF]/u;

function checkRootLines(block: string, allowedKeys: ReadonlySet<string>): void {
  let first = true;
  for (const raw of block.split('\n')) {
    const line = raw.replace(/\r+$/, '');
    if (line.startsWith('\t'))
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    if (/^ *(#|$)/.test(line)) continue;
    const indented = line.startsWith(' ');
    if (indented && first)
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    first = false;
    if (indented) continue;
    const key = ROOT_KEY_LINE.exec(line)?.[1];
    if (key === undefined)
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    if (!allowedKeys.has(key))
      throw new PluginCapableListRefusedError(setsKey(ONE_FILE, key));
  }
}

function frontmatterOf(text: string): string | undefined {
  const lines = text
    .replace(/^\uFEFF/, '')
    .trimStart()
    .split('\n');
  const opening = lines[0] ?? '';
  if (!FENCE.test(opening)) {
    if (opening.startsWith(FENCE_MARK) && HIDDEN_BREAK.test(`${opening}\n`))
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    return undefined;
  }
  const end = lines.findIndex((line, i) => i > 0 && FENCE.test(line));
  const closing = lines[end] ?? '';
  const second = end === 1 && lines.slice(2).some((line) => FENCE.test(line));
  if (
    end === -1 ||
    second ||
    !PLAIN_FENCE.test(
      opening.endsWith('\r') ? closing.replace(/\r$/, '') : closing,
    )
  )
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  const block = lines.slice(1, end).join('\n');
  if (block.includes(FENCE_MARK) || HIDDEN_BREAK.test(`${block}\n`))
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  return block;
}

function frontmatterKeys(block: string): string[] {
  let marked = false;
  let nodes = 0;
  const listener = (event: string, state: State): void => {
    if (event !== 'close') return;
    nodes += 1;
    const anchor: unknown = Reflect.get(state, 'anchor');
    const tag: unknown = Reflect.get(state, 'tag');
    if (
      (anchor !== null && anchor !== undefined) ||
      (tag !== null && tag !== '?')
    )
      marked = true;
  };
  let parsed: unknown;
  try {
    parsed = load(block, { schema: NO_TYPES, json: false, listener });
  } catch {
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  }
  if (parsed === undefined || parsed === null) return [];
  if (marked || nodes === 0 || !isRecord(parsed))
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  return Object.keys(parsed);
}

async function checkMarkdown(
  path: string,
  size: number,
  allowedKeys: ReadonlySet<string> | undefined,
  usedBy: PluginListUser,
): Promise<void> {
  if (size > MAX_MARKDOWN_BYTES)
    throw new PluginCapableListRefusedError(FILE_TOO_LARGE);
  const text = await refusedOnError(readFile(path, 'utf8'), FILE_UNREADABLE);
  const block = allowedKeys && frontmatterOf(text);
  if (allowedKeys && block !== undefined) {
    const refused = pluginHeaderKeys(block).find(
      (key) => !allowedKeys.has(key),
    );
    if (refused !== undefined)
      throw new PluginCapableListRefusedError(setsKey(ONE_FILE, refused));
    checkRootLines(block, allowedKeys);
  }
  if (usedBy !== 'chat' && CLAUDE_SHELL_LINE.test(text))
    throw new PluginCapableListRefusedError(RUNS_SHELL);
}

async function checkEntries(
  dir: string,
  usedBy: PluginListUser,
): Promise<void> {
  const top = await readdir(dir, { withFileTypes: true }).catch(() => {
    throw new PluginCapableListRefusedError('a plugin is unreadable');
  });
  const components: [string, ReadonlySet<string> | undefined][] = [];
  for (const entry of top) {
    if (entry.isSymbolicLink())
      throw new PluginCapableListRefusedError(CONTAINS_LINK);
    const keys = entry.isDirectory() && FRONTMATTER_KEYS.get(entry.name);
    if (keys) components.push([join(dir, entry.name), keys]);
    else if (entry.isDirectory() && NEVER_LOADED_DIRS.has(entry.name))
      components.push([join(dir, entry.name), undefined]);
    else if (entry.isFile() && entry.name === INDEX_FILE) {
      const info = await refusedOnError(
        lstat(join(dir, entry.name)),
        'a plugin is unreadable',
      );
      if (!info.isFile())
        throw new PluginCapableListRefusedError(containsPart(entry.name));
      if (info.size > MAX_INDEX_BYTES)
        throw new PluginCapableListRefusedError(FILE_TOO_LARGE);
    } else if (entry.isDirectory() && entry.name === MANIFEST_DIR) continue;
    else if (
      entry.isFile() &&
      (DOC_FILE.test(entry.name) ||
        PICTURE_FILE.test(entry.name) ||
        SERVER_CODE_FILE.test(entry.name) ||
        NEVER_LOADED_FILES.has(entry.name))
    )
      continue;
    else throw new PluginCapableListRefusedError(containsPart(entry.name));
  }
  for (const entry of await refusedOnError(
    readdir(join(dir, MANIFEST_DIR), { withFileTypes: true }),
    'a plugin is unreadable',
  ))
    if (
      !entry.isFile() ||
      !(MANIFEST_DIR_FILES.has(entry.name) || PICTURE_FILE.test(entry.name))
    )
      throw new PluginCapableListRefusedError(containsPart(entry.name));
  let seen = 0;
  const walk = async (
    path: string,
    depth: number,
    keys: ReadonlySet<string> | undefined,
  ): Promise<void> => {
    if (depth > MAX_COMPONENT_DEPTH)
      throw new PluginCapableListRefusedError(TOO_DEEP);
    const entries = await readdir(path, { withFileTypes: true }).catch(() => {
      throw new PluginCapableListRefusedError('a plugin is unreadable');
    });
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_COMPONENT_ENTRIES)
        throw new PluginCapableListRefusedError(TOO_MANY_FILES);
      const child = join(path, entry.name);
      const info = await refusedOnError(lstat(child), 'a plugin is unreadable');
      if (info.isSymbolicLink())
        throw new PluginCapableListRefusedError(CONTAINS_LINK);
      if (info.isDirectory()) await walk(child, depth + 1, keys);
      else if (!info.isFile())
        throw new PluginCapableListRefusedError(containsPart(entry.name));
      else if (keys && /\.md$/i.test(entry.name))
        await checkMarkdown(
          child,
          info.size,
          keys === SKILL_FILE_KEYS && !ONLY_LOADED_SKILL_FILE.test(entry.name)
            ? undefined
            : keys,
          usedBy,
        );
    }
  };
  for (const [component, keys] of components) {
    const info = await refusedOnError(
      lstat(component),
      'a plugin is unreadable',
    );
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new PluginCapableListRefusedError(CONTAINS_LINK);
    await walk(component, 1, keys);
  }
}

export async function validatePluginCapableList(
  entries: unknown,
  roots: readonly string[],
  skillRoots: readonly string[] = [],
  usedBy: PluginListUser = 'delegate',
): Promise<ValidatedPluginCapableList> {
  if (!Array.isArray(entries))
    throw new PluginCapableListRefusedError('the list is not an array');
  if (entries.length > PLUGIN_CAPABLE_SESSION_MAX_PLUGINS)
    throw new PluginCapableListRefusedError('the list is too long');
  const bases = await resolvedRoots(roots, entries.length === 0);
  const skillBases =
    skillRoots.length === 0 ? [] : await resolvedRoots(skillRoots, true);
  const ids = new Set<string>();
  const paths = new Set<string>();
  const plugins: { readonly id: string; readonly path: string }[] = [];
  const given: readonly unknown[] = entries;
  for (const entry of given) {
    if (!isRecord(entry) || !hasExactKeys(entry, ENTRY_KEYS))
      throw new PluginCapableListRefusedError('an entry has unexpected fields');
    const { id, path } = entry;
    if (typeof id !== 'string' || !PLUGIN_ID.test(id))
      throw new PluginCapableListRefusedError('a plugin id is invalid');
    if (
      typeof path !== 'string' ||
      path.length > MAX_PATH_LENGTH ||
      path.includes('\0') ||
      !isAbsolute(path)
    )
      throw new PluginCapableListRefusedError('a plugin path is invalid');
    const real = await refusedOnError(
      realpath(path),
      'a plugin path is unreadable',
    );
    if (!bases.some((base) => within(base, real)))
      throw new PluginCapableListRefusedError(
        'a plugin is outside the plugin roots',
      );
    const info = await refusedOnError(
      stat(real),
      'a plugin path is unreadable',
    );
    if (!info.isDirectory())
      throw new PluginCapableListRefusedError('a plugin is not a directory');
    await namingPlugin(
      id,
      skillBases.some((base) => within(base, real))
        ? checkSkillCopy(real)
        : checkManifest(real, usedBy),
    );
    const key = hostOperatingSystem() === 'win32' ? real.toLowerCase() : real;
    if (ids.has(id) || paths.has(key))
      throw new PluginCapableListRefusedError('a plugin is listed twice');
    ids.add(id);
    paths.add(key);
    plugins.push(Object.freeze({ id, path: real }));
  }
  const digest = createHash('sha256')
    .update(JSON.stringify(plugins.map(({ id, path }) => [id, path])))
    .digest('hex');
  const list: ValidatedPluginCapableList = Object.freeze({
    plugins: Object.freeze(plugins),
    digest,
  });
  admitted.add(list);
  return list;
}

export function createPluginCapableSession(
  plugins: ValidatedPluginCapableList,
  mcp?: TurnMcpServers,
): PluginCapableSessionIsolation {
  if (!admitted.has(plugins))
    throw new PluginCapableListRefusedError('the list was not validated');
  const mcpServers = mcp ? claudeTurnMcpServers(mcp) : {};
  return {
    plugins,
    tools: {
      isolateSdkOptions(options, canopy) {
        const isolated = pluginFreeSession.tools.isolateSdkOptions(
          options,
          canopy,
        );
        return {
          ...isolated,
          plugins: plugins.plugins.map(({ path }) => ({
            type: 'local' as const,
            path,
          })),
          mcpServers: { ...mcpServers, ...isolated.mcpServers },
          settings: { ...isolated.settings, disableSkillShellExecution: true },
        };
      },
    },
  };
}
