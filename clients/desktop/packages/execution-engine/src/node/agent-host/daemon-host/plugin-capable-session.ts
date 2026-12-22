import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { load, Schema, type State } from 'js-yaml';
import {
  pluginFreeSession,
  type PluginFreeCanopyRoute,
  type PluginFreeIsolatedSdkOptions,
  type PluginFreeSdkOptions,
  type PluginFreeSdkSettings,
} from './plugin-free-session';

/*
 * The plugin-capable isolation variant for the daemon's long-lived Claude
 * sessions (CAN-9909 L3). It is the plugin-free isolation with one change:
 * the SDK attempt gets an explicit plugin list the daemon validated, instead
 * of none. Every other field (env allowlist, no setting sources, strict MCP
 * config with only the daemon-minted Canopy route, narrowed settings, no
 * plugin dirs, no auto-memory) is taken from `pluginFreeSession` unchanged,
 * so nothing here can widen what a plugin-free turn gets.
 *
 * A plugin is admitted only when it is a directory under one of the
 * daemon's plugin roots (after resolving symlinks), carries a plain
 * `.claude-plugin/plugin.json` with metadata keys only, and ships nothing
 * that runs outside the tool permission check. Its top level holds only
 * the manifest, the markdown component directories (commands, agents,
 * skills, output styles) and README, LICENSE, LICENCE or CHANGELOG files,
 * so hooks, MCP or LSP servers, settings and any component type added
 * later are refused. No entry anywhere in it is a symlink, and every
 * component markdown file is read. Its frontmatter is parsed as YAML (no
 * anchors, aliases or tags) and its decoded keys must all be on its
 * component type's short allowlist, so tool grants, hooks, MCP servers, a
 * permission mode, a shell and any key added later are refused. Because
 * the CLI's YAML parser can read a block differently (it quotes and
 * reparses a block it rejects), the block's lines are checked too,
 * independent of any parser: every column-0 line that is not blank or a
 * `#` comment must be a plain `key:` on the same allowlist, and the root
 * may not be indented or start with a tab. Any parser can only create a
 * top-level key from a column-0 line, so a key the CLI could read is on
 * the allowlist even where the parsers disagree. A quoted or escaped key
 * at column 0 is refused for the same reason. A block holding `---`
 * anywhere is refused, since the CLI ends frontmatter at the first `---`,
 * even mid-line. A file that runs a shell line when it expands (`!` +
 * backtick, a ```! block, or a marker argument substitution could
 * complete, such as `!$ARGUMENTS` or two adjacent placeholders) is
 * refused too, and the session's CLI runs with skill shell execution off.
 * What loads is plain prompt text; every tool call still goes through the
 * session's approval and fail-closed checks.
 *
 * The check runs when a session is prepared; the CLI reads the files when
 * it loads them. That is safe only while the plugin roots are written by
 * the daemon alone (never by the user or a turn), which whoever composes
 * the roots must keep true.
 */

/** How many plugins one session may load. */
export const PLUGIN_CAPABLE_SESSION_MAX_PLUGINS = 16;

const MAX_PATH_LENGTH = 4096;
const MAX_MANIFEST_BYTES = 64 * 1024;
const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENTRY_KEYS = ['id', 'path'];

/** Manifest keys that only describe the plugin. Anything else is refused. */
const MANIFEST_METADATA_KEYS = new Set([
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
]);

const MANIFEST_DIR = '.claude-plugin';
/** The only file the manifest directory may hold. */
const MANIFEST_FILE = 'plugin.json';
/** Top-level files a plugin may ship: documentation only. */
const DOC_FILE = /^(readme|license|licence|changelog)(\.[a-z0-9]+)?$/i;

/** Bounds on the walk of one plugin's component directories. */
const MAX_COMPONENT_ENTRIES = 2048;
const MAX_COMPONENT_DEPTH = 8;
const MAX_MARKDOWN_BYTES = 256 * 1024;

/**
 * The only directories a plugin's top level may hold, besides its manifest:
 * the component types whose files are plain markdown, each checked below.
 * Anything else (hooks, `.mcp.json`, `.lsp.json`, `settings.json`, or a
 * component type the CLI adds later) is refused.
 *
 * The frontmatter keys each component type may declare: description and
 * invocation metadata only (plus an agent's tool list, which only narrows
 * what it may ask for). Everything else is refused, including
 * `allowed-tools`, `hooks`, `mcpServers`, `permissionMode`, `shell`,
 * `context`, `agent`, a `<<` merge key and any key the CLI adds later.
 */
const INVOCATION_KEYS = [
  'name',
  'description',
  'argument-hint',
  'model',
  'disable-model-invocation',
  'user-invocable',
  'when_to_use',
];
const FRONTMATTER_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['commands', new Set(INVOCATION_KEYS)],
  ['skills', new Set(INVOCATION_KEYS)],
  ['agents', new Set([...INVOCATION_KEYS, 'tools', 'color'])],
  [
    'output-styles',
    new Set(['name', 'description', 'keep-coding-instructions']),
  ],
]);
/**
 * Shell the CLI runs while it expands a command or skill, including a
 * marker that argument substitution could complete: `!` or a backtick just
 * before a `$` placeholder (`!$ARGUMENTS`, ``` ``$1 ```), a backtick just
 * after one (`` $1`id` `` with `!` as the argument), or two adjacent
 * placeholders (`$1$2` with `!` and `` `id` ``). This also refuses inline
 * code such as `` `$HOME` ``, which fails closed. A lone placeholder whose
 * argument is a whole marker cannot be refused statically; skill shell
 * execution is off for that.
 */
const SHELL_INJECTION = /!`|```!|[!`]\$|\$[\w[\]{}]*`|\$[\w[\]{}]+\$/;
/**
 * A YAML schema with no types: an explicit tag (`!!str`, `!x`) is an
 * unknown tag, a `<<` key is a plain key, and scalars stay strings.
 */
const NO_TYPES = new Schema({ explicit: [] });
const FRONTMATTER_KEYS_REFUSED =
  'a plugin component declares frontmatter outside the allowed set';
const FRONTMATTER_UNSAFE = 'a plugin component has unsafe frontmatter';

/** Why a plugin list was refused; the message names no path. */
export class PluginCapableListRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`The plugin list was refused: ${reason}.`);
    this.name = 'PluginCapableListRefusedError';
  }
}

/** One plugin as the SDK receives it. */
export interface PluginCapableSdkPlugin {
  readonly type: 'local';
  readonly path: string;
}

/** A plugin list `validatePluginCapableList` admitted. */
export interface ValidatedPluginCapableList {
  /** Each plugin's id and resolved directory, in the order given. */
  readonly plugins: readonly {
    readonly id: string;
    readonly path: string;
  }[];
  /** Identifies the list: equal digests load the same plugins. */
  readonly digest: string;
}

/** The fields the plugin-capable isolation rebuilds for every SDK attempt. */
export type PluginCapableIsolatedSdkOptions = Omit<
  PluginFreeIsolatedSdkOptions,
  'plugins' | 'settings'
> & {
  readonly plugins: PluginCapableSdkPlugin[];
  /** The plugin-free settings, with skill and command shell lines off. */
  readonly settings: PluginFreeSdkSettings & {
    readonly disableSkillShellExecution: true;
  };
};

/** Isolation contract for a plugin-capable Claude session. */
export interface PluginCapableSessionIsolation {
  readonly plugins: ValidatedPluginCapableList;
  readonly tools: {
    isolateSdkOptions(
      options: PluginFreeSdkOptions,
      canopy: PluginFreeCanopyRoute | undefined,
    ): PluginCapableIsolatedSdkOptions;
  };
}

/** Only lists this module validated are ever loaded. */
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

/** True when `child` is strictly below `root` (both resolved). */
function within(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Runs a filesystem read, turning any error (a race, a permission change)
 * into a refusal that names no path.
 */
function refusedOnError<T>(read: Promise<T>, reason: string): Promise<T> {
  return read.catch(() => {
    throw new PluginCapableListRefusedError(reason);
  });
}

async function resolvedRoots(roots: readonly string[]): Promise<string[]> {
  if (roots.length === 0) throw new PluginCapableListRefusedError('no roots');
  const resolved: string[] = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0'))
      throw new PluginCapableListRefusedError('a root is not absolute');
    const real = await refusedOnError(realpath(root), 'a root is unreadable');
    const info = await refusedOnError(stat(real), 'a root is unreadable');
    if (!info.isDirectory())
      throw new PluginCapableListRefusedError('a root is not a directory');
    resolved.push(real);
  }
  return resolved;
}

async function checkManifest(dir: string): Promise<void> {
  const manifestDir = join(dir, '.claude-plugin');
  const manifest = join(manifestDir, 'plugin.json');
  // Both must be the plugin's own: a symlink could point anywhere.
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
    if (!MANIFEST_METADATA_KEYS.has(key))
      throw new PluginCapableListRefusedError(
        'a plugin manifest declares components outside the allowed set',
      );
  await checkEntries(dir);
}

const SHIPS_CODE = 'a plugin ships hooks, servers or settings';

/** A frontmatter fence line, read loosely: trailing spaces, CR, NBSP. */
const FENCE = /^---\s*$/;
/**
 * The CLI's own split, `/^---\s*\n([\s\S]*?)---\s*\n?/`, ends the block at
 * the first `---` anywhere after the opener, even mid-line. A block holding
 * `---` would be cut shorter there than here, so the CLI could parse (or
 * quote-and-reparse) text this check never saw.
 */
const FENCE_MARK = '---';
/**
 * A column-0 frontmatter line that starts a top-level key: the union of
 * the CLI's quote-and-retry key patterns. A quoted key does not match.
 */
const ROOT_KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]|$)/;

/**
 * Checks a frontmatter block line by line, independent of any YAML
 * parser. Each parser, including the CLI's retry of a block its parser
 * rejects, can create a top-level key only from a column-0 line, so every
 * such line that is not blank or a `#` comment must be an allowed plain
 * `key:`. An indented first line (an indented root mapping) and any line
 * that starts with a tab (which the CLI's retry widens) are refused.
 */
function checkRootLines(block: string, allowedKeys: ReadonlySet<string>): void {
  let first = true;
  for (const raw of block.split('\n')) {
    const line = raw.replace(/\r+$/, '');
    if (line.startsWith('\t'))
      throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
    // Only spaces indent YAML: a line led by NBSP is content, not blank.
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
      throw new PluginCapableListRefusedError(FRONTMATTER_KEYS_REFUSED);
  }
}

/**
 * The frontmatter block of a markdown file, or undefined when it has none.
 * The opener is read more loosely than any CLI would (a BOM, blank lines
 * and any trailing whitespace), so a file the CLI reads as frontmatter is
 * never read here as plain text. An unterminated block is refused, and so
 * is a block holding `---` anywhere: then the CLI's block and this one
 * are always the same text.
 */
function frontmatterOf(text: string): string | undefined {
  const lines = text
    .replace(/^\uFEFF/, '')
    .trimStart()
    .split('\n');
  if (!FENCE.test(lines[0] ?? '')) return undefined;
  const end = lines.findIndex((line, i) => i > 0 && FENCE.test(line));
  if (end === -1) throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  const block = lines.slice(1, end).join('\n');
  if (block.includes(FENCE_MARK))
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  return block;
}

/**
 * The decoded top-level keys of a frontmatter block. Parsed as one YAML
 * document with no types; a parse error, a duplicate key, an anchor, an
 * alias, a tag, or a root that is not a mapping is refused.
 */
function frontmatterKeys(block: string): string[] {
  let marked = false;
  let nodes = 0;
  const listener = (event: string, state: State): void => {
    if (event !== 'close') return;
    nodes += 1;
    const anchor: unknown = Reflect.get(state, 'anchor');
    const tag: unknown = Reflect.get(state, 'tag');
    // An untagged node closes with no tag, or `?` for a plain scalar.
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
  // No close event for a parsed document: the parser changed, so refuse.
  if (marked || nodes === 0 || !isRecord(parsed))
    throw new PluginCapableListRefusedError(FRONTMATTER_UNSAFE);
  return Object.keys(parsed);
}

async function checkMarkdown(
  path: string,
  size: number,
  allowedKeys: ReadonlySet<string>,
): Promise<void> {
  if (size > MAX_MARKDOWN_BYTES)
    throw new PluginCapableListRefusedError('a plugin component is too large');
  const text = await readFile(path, 'utf8').catch(() => {
    throw new PluginCapableListRefusedError('a plugin component is unreadable');
  });
  const block = frontmatterOf(text);
  if (block !== undefined) {
    if (frontmatterKeys(block).some((key) => !allowedKeys.has(key)))
      throw new PluginCapableListRefusedError(FRONTMATTER_KEYS_REFUSED);
    checkRootLines(block, allowedKeys);
  }
  if (SHELL_INJECTION.test(text))
    throw new PluginCapableListRefusedError(
      'a plugin component runs shell commands',
    );
}

/**
 * Admits the plugin's top level against the allowlist, then walks every
 * component directory: no symlinks, bounded size and depth, and every
 * markdown file checked.
 */
async function checkEntries(dir: string): Promise<void> {
  const top = await readdir(dir, { withFileTypes: true }).catch(() => {
    throw new PluginCapableListRefusedError('a plugin is unreadable');
  });
  const components: [string, ReadonlySet<string>][] = [];
  for (const entry of top) {
    if (entry.isSymbolicLink())
      throw new PluginCapableListRefusedError('a plugin ships a symlink');
    const keys = entry.isDirectory() && FRONTMATTER_KEYS.get(entry.name);
    if (keys) components.push([join(dir, entry.name), keys]);
    else if (entry.isDirectory() && entry.name === MANIFEST_DIR) continue;
    else if (entry.isFile() && DOC_FILE.test(entry.name)) continue;
    else throw new PluginCapableListRefusedError(SHIPS_CODE);
  }
  // The manifest directory holds the manifest alone.
  for (const entry of await refusedOnError(
    readdir(join(dir, MANIFEST_DIR), { withFileTypes: true }),
    'a plugin is unreadable',
  ))
    if (!entry.isFile() || entry.name !== MANIFEST_FILE)
      throw new PluginCapableListRefusedError(SHIPS_CODE);
  let seen = 0;
  const walk = async (
    path: string,
    depth: number,
    keys: ReadonlySet<string>,
  ): Promise<void> => {
    if (depth > MAX_COMPONENT_DEPTH)
      throw new PluginCapableListRefusedError('a plugin is nested too deep');
    const entries = await readdir(path, { withFileTypes: true }).catch(() => {
      throw new PluginCapableListRefusedError('a plugin is unreadable');
    });
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_COMPONENT_ENTRIES)
        throw new PluginCapableListRefusedError('a plugin has too many files');
      const child = join(path, entry.name);
      // lstat, not the dirent alone: a symlink is never followed.
      const info = await refusedOnError(lstat(child), 'a plugin is unreadable');
      if (info.isSymbolicLink())
        throw new PluginCapableListRefusedError('a plugin ships a symlink');
      if (info.isDirectory()) await walk(child, depth + 1, keys);
      else if (!info.isFile())
        throw new PluginCapableListRefusedError(SHIPS_CODE);
      else if (/\.md$/i.test(entry.name))
        await checkMarkdown(child, info.size, keys);
    }
  };
  for (const [component, keys] of components) {
    // The component directory itself is the plugin's own, never a link.
    const info = await refusedOnError(
      lstat(component),
      'a plugin is unreadable',
    );
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new PluginCapableListRefusedError('a plugin ships a symlink');
    await walk(component, 1, keys);
  }
}

/**
 * Admits a plugin list for a plugin-capable session, or throws
 * `PluginCapableListRefusedError`. `entries` is untrusted: each must be
 * exactly `{ id, path }`, with an absolute path whose resolved directory is
 * inside one of `roots`. The admitted list carries the resolved paths, so a
 * symlink swapped later never redirects the SDK outside the roots.
 */
export async function validatePluginCapableList(
  entries: unknown,
  roots: readonly string[],
): Promise<ValidatedPluginCapableList> {
  if (!Array.isArray(entries))
    throw new PluginCapableListRefusedError('the list is not an array');
  if (entries.length > PLUGIN_CAPABLE_SESSION_MAX_PLUGINS)
    throw new PluginCapableListRefusedError('the list is too long');
  const bases = await resolvedRoots(roots);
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
    await checkManifest(real);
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

/**
 * The isolation for a session that loads `plugins`, a list
 * `validatePluginCapableList` admitted. The plugin-free isolation runs first
 * and owns every field; only `plugins` is replaced, with a fresh copy of
 * the admitted list, whatever the session's own options asked for, and
 * `settings` gains `disableSkillShellExecution` (the validator already
 * refuses shell lines; this keeps the CLI from running any it would see).
 */
export function createPluginCapableSession(
  plugins: ValidatedPluginCapableList,
): PluginCapableSessionIsolation {
  if (!admitted.has(plugins))
    throw new PluginCapableListRefusedError('the list was not validated');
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
          settings: { ...isolated.settings, disableSkillShellExecution: true },
        };
      },
    },
  };
}
