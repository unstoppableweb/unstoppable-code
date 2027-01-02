import { isAbsolute, posix, resolve } from 'node:path';
import {
  buildPluginMemberInventory,
  classifyHarnessCompatibility,
  parseGitHubRepo,
  PLUGIN_HARNESSES,
  pluginMcpServerMember,
  readPluginMcpServerMap,
  resolvePluginPath,
  type ClaudePluginManifest,
  type CompatibilityFacetEvidence,
  type CompatibilityInventory,
  type PluginLspServerMember,
  type PluginMcpServerMember,
  type PluginModMember,
  type PublisherPluginManifest,
} from '@canopy/plugin-interop';
import {
  isPluginManifestPreviewName,
  parsePluginManifestPreviewMcpServer,
  PLUGIN_MANIFEST_PREVIEW_DESCRIPTION_MAX_LENGTH,
  PLUGIN_MANIFEST_PREVIEW_MAX_NAMES,
  PLUGIN_MANIFEST_PREVIEW_README_MAX_LENGTH,
  isPluginRevision,
  type HarnessCompatibilityHarness,
  type PluginInfo,
  type PluginManifestPreview,
  type PluginManifestPreviewFailure,
  type PluginManifestPreviewMcpServer,
  type PluginManifestPreviewResult,
} from '@canopy/protocol/plugins';
import { isPathInside, withContainedFile } from '../lib/path-safety';
import { readCatalogScannerFrontmatter } from '../lib/frontmatter';
import { allowsAutomaticCall } from '../local-only/policy';
import { loadMarketplacesCacheOnly } from './plugin-service';

interface PreviewFacetEvidence extends Omit<
  CompatibilityFacetEvidence,
  'inventory'
> {
  inventory: Omit<
    CompatibilityInventory,
    'mods' | 'mcpServers' | 'lspServers'
  > & {
    mods: readonly PluginModMember[];
    mcpServers: readonly PluginMcpServerMember[];
    lspServers: readonly PluginLspServerMember[];
  };
  mcpEndpoints: ReadonlyMap<string, PluginManifestPreviewMcpServer | null>;
  mcpConfigUnread: boolean;
  appsUnknown: boolean;
  appNames: readonly { readonly file: string; readonly name: string }[];
  configUnread: boolean;
  hookCount: number;
}

const API_HOST = 'https://api.github.com';
const RAW_HOST = 'https://raw.githubusercontent.com';
const REQUEST_TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 750;
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MEMBER_FILE_BYTES = 32 * 1024;
const MAX_DESCRIPTION_FILES = 40;
const OPTIONAL_READ_CONCURRENCY = 6;
const MAX_CONFIG_FILES = 40;
const OPTIONAL_READS_DEADLINE_MS = 15_000;
const README_PATTERN = /^readme\.md$/i;
const FRONT_MATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---/;
interface MemberLayout {
  readonly pattern: RegExp;
  readonly name: (captured: string) => string;
}

function markdownMemberName(file: string): string {
  return posix.basename(file, posix.extname(file));
}

const APP_FILE_PATTERN = /^apps\/[^/]*\.md$/;

const SKILL_MEMBER: MemberLayout = {
  pattern: /^skills\/([^/]+)\/SKILL\.md$/,
  name: (folder) => folder,
};
const COMMAND_MEMBER: MemberLayout = {
  pattern: /^commands\/([^/]*\.md)$/,
  name: markdownMemberName,
};
const AGENT_MEMBER: MemberLayout = {
  pattern: /^agents\/([^/]*\.md)$/,
  name: markdownMemberName,
};
const MEMBER_ROOTS: readonly string[] = ['skills', 'commands', 'agents'];
const MEMBER_KINDS: readonly {
  readonly type: 'skill' | 'command' | 'agent';
  readonly root: string;
  readonly layout: MemberLayout;
}[] = [
  { type: 'skill', root: 'skills', layout: SKILL_MEMBER },
  { type: 'agent', root: 'agents', layout: AGENT_MEMBER },
  { type: 'command', root: 'commands', layout: COMMAND_MEMBER },
];

function possibleMemberName(
  path: string,
  root: string,
  link: boolean,
): string | undefined {
  const [folder, name, file, ...rest] = path.split('/');
  if (folder?.toLowerCase() !== root || !name || rest.length > 0)
    return undefined;
  if (root === 'skills')
    return (file === undefined && link) || file?.toLowerCase() === 'skill.md'
      ? name
      : undefined;
  return file === undefined && name.endsWith('.md')
    ? markdownMemberName(name)
    : undefined;
}

const SUCCESS_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 10 * 60 * 1000;
const MIN_RATE_LIMIT_WAIT_MS = 1000;
const MAX_CACHE_ENTRIES = 256;
const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const NATIVE_MANIFEST_PATHS: readonly string[] = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.github/plugin/plugin.json',
];

const CUSTOM_ROOT_KEYS = ['skills', 'commands', 'agents'];
const CONFIG_KEYS = ['hooks', 'mcpServers', 'lspServers'] as const;
type ConfigKey = (typeof CONFIG_KEYS)[number];
const DEFAULT_CONFIG_PATHS: Record<ConfigKey, string> = {
  hooks: 'hooks/hooks.json',
  mcpServers: '.mcp.json',
  lspServers: '.lsp.json',
};

class PreviewFailure extends Error {
  constructor(readonly reason: PluginManifestPreviewFailure) {
    super(reason);
    this.name = 'PreviewFailure';
  }
}

interface CacheEntry {
  readonly result: Promise<PluginManifestPreviewResult>;
  expiresAt: number;
  failed?: true;
}

const cache = new Map<string, CacheEntry>();
let rateLimitedUntil = 0;

function politeWait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

async function fetchResponse(
  url: string,
  deadline?: AbortSignal,
  accept = 'application/vnd.github+json',
): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (Date.now() < rateLimitedUntil) throw new PreviewFailure('rate_limited');
    if (deadline?.aborted) throw new PreviewFailure('unavailable');
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: accept,
          'User-Agent': 'plugin-manifest-preview',
        },
        redirect: 'follow',
        signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout,
      });
    } catch {
      if (attempt === 0 && !deadline?.aborted) {
        await politeWait(RETRY_DELAY_MS, deadline);
        continue;
      }
      throw new PreviewFailure('unavailable');
    }
    if (response.ok) return response;
    const primary = response.headers.get('x-ratelimit-remaining') === '0';
    const throttled =
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.has('retry-after') ||
          primary ||
          (await saysSecondaryRateLimit(response))));
    discardBody(response);
    if (response.status === 404) throw new PreviewFailure('not_found');
    if (throttled) {
      rateLimitedUntil = Math.max(
        rateLimitedUntil,
        rateLimitDeadline(response.headers, primary),
      );
      throw new PreviewFailure('rate_limited');
    }
    if (response.status >= 500 && attempt === 0 && !deadline?.aborted) {
      await politeWait(RETRY_DELAY_MS, deadline);
      continue;
    }
    throw new PreviewFailure('unavailable');
  }
  throw new PreviewFailure('unavailable');
}

const MAX_REFUSAL_BYTES = 4096;
const RATE_LIMIT_MESSAGE =
  /secondary rate limit|abuse detection|rate limit exceeded/i;
const RATE_LIMIT_MESSAGE_MAX_LENGTH = 'secondary rate limit'.length;

async function saysSecondaryRateLimit(response: Response): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = MAX_REFUSAL_BYTES;
  let body = '';
  try {
    while (remaining > 0) {
      const part = await reader.read();
      if (part.done) return false;
      const from = Math.max(0, body.length - RATE_LIMIT_MESSAGE_MAX_LENGTH);
      body += decoder.decode(part.value.subarray(0, remaining), {
        stream: true,
      });
      remaining -= part.value.byteLength;
      if (RATE_LIMIT_MESSAGE.test(body.slice(from))) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function rateLimitDeadline(headers: Headers, primary: boolean): number {
  const now = Date.now();
  const ahead = (deadline: number): boolean =>
    Number.isFinite(deadline) && deadline > now;
  const candidates: number[] = [];
  const retryAfter = headers.get('retry-after')?.trim() ?? '';
  if (/^\d+$/.test(retryAfter))
    candidates.push(now + Number(retryAfter) * 1000);
  else if (retryAfter) candidates.push(Date.parse(retryAfter));
  const reset = primary ? (headers.get('x-ratelimit-reset')?.trim() ?? '') : '';
  if (/^\d+$/.test(reset)) candidates.push(Number(reset) * 1000);
  const deadline = candidates.find(ahead) ?? now + FAILURE_TTL_MS;
  return Math.max(deadline, now + MIN_RATE_LIMIT_WAIT_MS);
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function readPrefix(
  response: Response,
  maxBytes: number,
  keepBom = false,
): Promise<{ body: string; truncated?: true }> {
  if (!response.body) return { body: '' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { ignoreBOM: keepBom });
  let remaining = maxBytes;
  let body = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return { body: body + decoder.decode() };
      body += decoder.decode(part.value.subarray(0, remaining), {
        stream: true,
      });
      if (part.value.byteLength > remaining) {
        void reader.cancel().catch(() => undefined);
        return { body, truncated: true };
      }
      remaining -= part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchText(
  url: string,
  maxBytes: number,
  options: {
    readonly deadline?: AbortSignal;
    readonly accept?: string;
    readonly keepBom?: boolean;
  } = {},
): Promise<string> {
  const response = await fetchResponse(url, options.deadline, options.accept);
  const length = Number(response.headers.get('content-length'));
  if (length > maxBytes) {
    discardBody(response);
    throw new PreviewFailure('unavailable');
  }
  const { body, truncated } = await readPrefix(
    response,
    maxBytes,
    options.keepBom,
  );
  if (truncated) throw new PreviewFailure('unavailable');
  return body;
}

const BOM = '\uFEFF';

interface PreviewSource {
  readonly repo: string;
  readonly ref: string;
}

function encodeSegments(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/');
}

function rawFileUrl(source: PreviewSource, path: string): string {
  return `${RAW_HOST}/${source.repo}/${source.ref}/${encodeSegments(path)}`;
}

function isNamed(value: unknown): boolean {
  return value != null && value !== '';
}

function resolvePreviewSource(
  externalSource: NonNullable<PluginInfo['externalSource']>,
): PreviewSource | null {
  const url =
    typeof externalSource.url === 'string' ? externalSource.url : undefined;
  const repo = url ? parseGitHubRepo(url) : null;
  if (!repo || !REPO_PATTERN.test(repo)) return null;
  if (
    ('ref' in externalSource && isNamed(externalSource.ref)) ||
    ('path' in externalSource && isNamed(externalSource.path))
  )
    return null;
  const sha = externalSource.sha;
  return {
    repo,
    ref: typeof sha === 'string' && SHA_PATTERN.test(sha) ? sha : 'HEAD',
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRateLimit(error: unknown): error is PreviewFailure {
  return error instanceof PreviewFailure && error.reason === 'rate_limited';
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

async function pinSource(source: PreviewSource): Promise<PreviewSource> {
  if (source.ref !== 'HEAD') return source;
  const text = (
    await fetchText(`${API_HOST}/repos/${source.repo}/commits/HEAD`, 4096, {
      accept: 'application/vnd.github.sha',
    })
  ).trim();
  const body = COMMIT_SHA_PATTERN.test(text) ? null : parseJson(text);
  const sha = isRecord(body) ? body.sha : text;
  if (typeof sha !== 'string' || !COMMIT_SHA_PATTERN.test(sha))
    throw new PreviewFailure('unavailable');
  return { repo: source.repo, ref: sha.toLowerCase() };
}

async function readTree(source: PreviewSource): Promise<{
  paths: string[];
  symlinks: ReadonlySet<string>;
  emptyFiles: ReadonlySet<string>;
  truncated: boolean;
}> {
  const body = parseJson(
    await fetchText(
      `${API_HOST}/repos/${source.repo}/git/trees/${encodeURIComponent(source.ref)}?recursive=1`,
      MAX_TREE_BYTES,
    ),
  );
  if (!isRecord(body) || !Array.isArray(body.tree))
    throw new PreviewFailure('unavailable');
  const paths: string[] = [];
  const symlinks = new Set<string>();
  const emptyFiles = new Set<string>();
  for (const item of body.tree) {
    if (
      !isRecord(item) ||
      item.type !== 'blob' ||
      typeof item.path !== 'string'
    )
      continue;
    paths.push(item.path);
    if (item.mode === '120000') symlinks.add(item.path);
    if (item.size === 0) emptyFiles.add(item.path);
  }
  return { paths, symlinks, emptyFiles, truncated: body.truncated === true };
}

function caseVariantLookup(paths: Iterable<string>): (path: string) => boolean {
  const children = new Map<string, number>();
  const spellings: (string | true)[] = [];
  const segments = (path: string): [string[], string[]] => [
    path.split('/'),
    path.toLowerCase().split('/'),
  ];
  for (const path of paths) {
    const [spelled, lower] = segments(path);
    let node = -1;
    spelled.forEach((segment, index) => {
      const key = `${node}/${lower[index] ?? ''}`;
      let child = children.get(key);
      if (child === undefined) {
        child = spellings.length;
        children.set(key, child);
        spellings.push(segment);
      } else if (spellings[child] !== segment) spellings[child] = true;
      node = child;
    });
  }
  return (path) => {
    const [spelled, lower] = segments(path);
    let node = -1;
    for (const [index, segment] of spelled.entries()) {
      const child = children.get(`${node}/${lower[index] ?? ''}`);
      if (child === undefined) return false;
      if (spellings[child] !== segment) return true;
      node = child;
    }
    return false;
  };
}

function symlinkLookup(symlinks: Iterable<string>): (path: string) => boolean {
  const children = new Map<string, number>();
  const links = new Set<number>();
  for (const link of symlinks) {
    let node = 0;
    for (const segment of link.toLowerCase().split('/')) {
      const key = `${node}/${segment}`;
      let child = children.get(key);
      if (child === undefined) {
        child = children.size + 1;
        children.set(key, child);
      }
      node = child;
    }
    links.add(node);
  }
  return (path) => {
    if (links.size === 0) return false;
    let node = 0;
    for (const segment of path.toLowerCase().split('/')) {
      const child = children.get(`${node}/${segment}`);
      if (child === undefined) return false;
      if (links.has(child)) return true;
      node = child;
    }
    return false;
  };
}

function declaresContent(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return isRecord(value) && Object.keys(value).length > 0;
}

function overridesMemberRoot(value: unknown): boolean {
  return typeof value === 'string' ? value.length > 0 : declaresContent(value);
}

function configuredMemberPaths(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function readsDefaultMemberRoot(value: unknown, root: string): boolean {
  const configured = configuredMemberPaths(value);
  return (
    configured.length === 0 ||
    configured.some((entry) => {
      const resolved = pluginPathEntry(entry);
      return 'path' in resolved && resolved.path === root;
    })
  );
}

function capped(values: Iterable<string>): string[] {
  return [...new Set(values)]
    .filter(isPluginManifestPreviewName)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, PLUGIN_MANIFEST_PREVIEW_MAX_NAMES);
}

function matches(paths: readonly string[], layout: MemberLayout): string[] {
  return paths.flatMap((path) => {
    const match = layout.pattern.exec(path)?.[1];
    return match ? [layout.name(match)] : [];
  });
}

type ConfigEntry =
  | { readonly path: string }
  | { readonly unresolved: 'ignored' | 'unread' };

const CONTAINMENT_ROOT = resolve('/plugin');
const MAX_PLUGIN_PATH_LENGTH = 4096;

function pluginPathEntry(entry: string): ConfigEntry {
  if (
    entry.length > MAX_PLUGIN_PATH_LENGTH ||
    entry.includes('\\') ||
    entry.startsWith('/') ||
    /^[A-Za-z]:/.test(entry)
  )
    return { unresolved: 'unread' };
  const path = resolvePluginPath(entry);
  if (path === null) return { unresolved: 'unread' };
  return isPathInside(CONTAINMENT_ROOT, resolve(CONTAINMENT_ROOT, path))
    ? { path }
    : { unresolved: 'ignored' };
}

function configEntry(entry: unknown): ConfigEntry {
  if (typeof entry !== 'string') return { unresolved: 'ignored' };
  const resolved = pluginPathEntry(entry);
  return 'path' in resolved && !resolved.path
    ? { unresolved: 'ignored' }
    : resolved;
}

function declaredEntries(value: unknown): ConfigEntry[] | null {
  const list = typeof value === 'string' ? [value] : value;
  return Array.isArray(list) ? list.map(configEntry) : null;
}

function previewAppMembers(
  value: unknown,
  listed: ReadonlySet<string>,
  markdownByParent: ReadonlyMap<string, readonly string[]>,
  emptyFiles: ReadonlySet<string>,
  unseen: (path: string) => boolean,
): {
  members: { name: string; file: string }[];
  complete: boolean;
} | null {
  if (value !== undefined && typeof value !== 'string' && !Array.isArray(value))
    return null;
  const declared = configuredMemberPaths(value);
  const roots = new Set<string>();
  let complete = true;
  for (const entry of declared.length > 0 ? declared : ['apps']) {
    const root = pluginPathEntry(entry);
    if ('unresolved' in root) {
      if (root.unresolved === 'unread') complete = false;
      continue;
    }
    roots.add(root.path);
  }
  const members = new Set<string>();
  for (const root of roots) {
    if (unseen(root)) {
      complete = false;
      continue;
    }
    const files = listed.has(root)
      ? [root]
      : (markdownByParent.get(root) ?? []);
    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      if (unseen(file)) complete = false;
      else if (!emptyFiles.has(file)) members.add(file);
    }
  }
  return {
    members: [...members].map((file) => ({
      name: markdownMemberName(file),
      file,
    })),
    complete,
  };
}

type PreviewConfig =
  | {
      readonly entries: readonly ConfigEntry[];
      readonly paths: readonly string[];
      readonly required: boolean;
    }
  | { readonly inline: Record<string, unknown> };

function configSource(key: ConfigKey, value: unknown): PreviewConfig | null {
  if (isRecord(value)) return { inline: value };
  if (value === undefined || value === '') {
    const path = DEFAULT_CONFIG_PATHS[key];
    return { entries: [{ path }], paths: [path], required: false };
  }
  const entries = declaredEntries(value);
  if (!entries) return null;
  const paths = entries.flatMap((entry) =>
    'path' in entry ? [entry.path] : [],
  );
  const uniquePaths =
    key === 'mcpServers'
      ? [...new Set(paths.reverse())].reverse()
      : [...new Set(paths)];
  return { entries, paths: uniquePaths, required: true };
}

function configHolds(key: ConfigKey, record: Record<string, unknown>): boolean {
  switch (key) {
    case 'hooks': {
      const hooks = isRecord(record.hooks) ? record.hooks : record;
      return Object.keys(hooks).some((event) => event !== 'modules');
    }
    case 'mcpServers':
      return (
        Object.keys(isRecord(record.mcpServers) ? record.mcpServers : record)
          .length > 0
      );
    case 'lspServers':
      return Object.keys(record).length > 0;
  }
}

function scannedHookCount(config: Record<string, unknown>): number {
  const hooks = isRecord(config.hooks) ? config.hooks : config;
  let count = 0;
  for (const [event, entries] of Object.entries(hooks)) {
    if (event === 'modules' || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const members: unknown[] = Array.isArray(entry.hooks)
        ? entry.hooks
        : [entry];
      count += members.filter(isRecord).length;
    }
  }
  return count;
}

function modulesWellFormed(config: Record<string, unknown>): boolean {
  return (
    config.modules === undefined ||
    (Array.isArray(config.modules) &&
      config.modules.every((module) => typeof module === 'string'))
  );
}

function hooksWellFormed(config: Record<string, unknown>): boolean {
  if (config.hooks !== undefined && !isRecord(config.hooks)) return false;
  if (!modulesWellFormed(config)) return false;
  const hooks = isRecord(config.hooks) ? config.hooks : config;
  for (const [event, entries] of Object.entries(hooks)) {
    if (event === 'modules') continue;
    if (!Array.isArray(entries)) return false;
    for (const entry of entries) {
      if (!isRecord(entry)) return false;
      if (entry.matcher !== undefined && typeof entry.matcher !== 'string')
        return false;
      if (entry.hooks !== undefined && !Array.isArray(entry.hooks))
        return false;
      const members = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const member of members) {
        if (!isRecord(member)) return false;
        if (member.type !== undefined && typeof member.type !== 'string')
          return false;
        if (member.async !== undefined && typeof member.async !== 'boolean')
          return false;
        if (
          (member.type === undefined || member.type === 'command') &&
          (typeof member.command !== 'string' || !member.command.trim())
        )
          return false;
      }
    }
  }
  return true;
}

const COMPATIBILITY_HARNESSES = PLUGIN_HARNESSES.filter(
  (id): id is HarnessCompatibilityHarness => id !== 'antigravity',
);

function previewMcpTransport(
  definition: Record<string, unknown>,
): 'disabled-http' | 'command' | 'http' | undefined {
  const http =
    typeof definition.url === 'string' &&
    (!definition.type || definition.type === 'http');
  if (http && definition.enabled === false) return 'disabled-http';
  if (typeof definition.command === 'string') return 'command';
  return http ? 'http' : undefined;
}

function pluginMcpServerLoadableHarnesses(
  definition: unknown,
): HarnessCompatibilityHarness[] | undefined {
  if (!isRecord(definition)) return undefined;
  switch (previewMcpTransport(definition)) {
    case 'disabled-http':
      return [];
    case 'command':
      if (typeof definition.command !== 'string' || !definition.command.trim())
        return undefined;
      return definition.enabled === false
        ? ['claude']
        : [...COMPATIBILITY_HARNESSES];
    case 'http':
      return typeof definition.url === 'string' && definition.url.trim()
        ? [...COMPATIBILITY_HARNESSES]
        : undefined;
    default:
      return undefined;
  }
}

function previewMcpServerMember(
  name: string,
  definition: unknown,
): PluginMcpServerMember | null {
  if (!isRecord(definition)) return null;
  switch (previewMcpTransport(definition)) {
    case 'command':
      return pluginMcpServerMember(name, {
        ...definition,
        type: 'stdio',
        url: undefined,
      });
    case 'disabled-http':
    case 'http':
      return pluginMcpServerMember(name, { ...definition, type: 'http' });
    default:
      return pluginMcpServerMember(name, definition);
  }
}

function previewMcpEndpoint(
  name: string,
  definition: unknown,
): PluginManifestPreviewMcpServer | null {
  if (!isRecord(definition)) return null;
  switch (previewMcpTransport(definition)) {
    case 'disabled-http':
    case 'http':
      return parsePluginManifestPreviewMcpServer({
        name,
        type: 'http',
        url: definition.url,
      });
    case 'command': {
      const { args } = definition;
      if (
        args !== undefined &&
        !(Array.isArray(args) && args.every((arg) => typeof arg === 'string'))
      )
        return null;
      return parsePluginManifestPreviewMcpServer({
        name,
        type: 'command',
        command: definition.command,
        ...(args === undefined ? {} : { args }),
      });
    }
    default:
      return null;
  }
}

function mcpDefinitionsOk(definitions: readonly unknown[]): boolean {
  return definitions.every(
    (definition) =>
      isRecord(definition) &&
      definition.providerConnector === undefined &&
      (definition.type === undefined ||
        (typeof definition.type === 'string' &&
          ['stdio', 'http', 'sse'].includes(definition.type))) &&
      ((typeof definition.command === 'string' && definition.command.trim()) ||
        (typeof definition.url === 'string' && definition.url.trim())),
  );
}

const READ_PRIORITY = { config: 0, readme: 1, description: 2 } as const;
type ReadPriority = (typeof READ_PRIORITY)[keyof typeof READ_PRIORITY];

function optionalReadLimiter(
  signal: AbortSignal,
  onFailure: (error: unknown) => void,
): (priority: ReadPriority, read: () => Promise<void>) => Promise<void> {
  let active = 0;
  const waiting: { readonly priority: ReadPriority; start: () => void }[] = [];
  const release = (): void => {
    const next = waiting.shift();
    if (next) next.start();
    else active -= 1;
  };
  return async (priority, read) => {
    if (signal.aborted) return;
    if (active < OPTIONAL_READ_CONCURRENCY) active += 1;
    else
      await new Promise<void>((start) => {
        const after = waiting.findIndex((entry) => entry.priority > priority);
        waiting.splice(after === -1 ? waiting.length : after, 0, {
          priority,
          start,
        });
      });
    try {
      if (!signal.aborted) await read();
    } catch (error) {
      onFailure(error);
    } finally {
      release();
    }
  };
}

function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > PLUGIN_MANIFEST_PREVIEW_DESCRIPTION_MAX_LENGTH
    ? `${collapsed.slice(0, PLUGIN_MANIFEST_PREVIEW_DESCRIPTION_MAX_LENGTH - 1)}…`
    : collapsed;
}

interface BuiltPreview {
  readonly preview: PluginManifestPreview;
  readonly partial: boolean;
}

async function buildPreview(
  listingSource: PreviewSource,
  provider: 'claude' | 'codex',
): Promise<BuiltPreview> {
  const source = await pinSource(listingSource);
  const tree = await readTree(source);
  const optional = new AbortController();
  const timer = setTimeout(() => optional.abort(), OPTIONAL_READS_DEADLINE_MS);
  try {
    return await buildPreviewFromTree(source, provider, tree, optional);
  } finally {
    clearTimeout(timer);
  }
}

async function buildPreviewFromTree(
  source: PreviewSource,
  provider: 'claude' | 'codex',
  {
    paths,
    symlinks,
    emptyFiles,
    truncated,
  }: Awaited<ReturnType<typeof readTree>>,
  optional: AbortController,
): Promise<BuiltPreview> {
  const listed = new Set(paths);
  const behindSymlink = symlinkLookup(symlinks);
  const markdownByParent = new Map<string, string[]>();
  for (const path of paths) {
    if (!path.endsWith('.md')) continue;
    const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const siblings = markdownByParent.get(parent);
    if (siblings) siblings.push(path);
    else markdownByParent.set(parent, [path]);
  }
  const caseVariant = caseVariantLookup(paths);
  const unseen = (path: string): boolean =>
    behindSymlink(path) ||
    caseVariant(path) ||
    (truncated && !listed.has(path));
  const readable = (path: string): boolean => listed.has(path) && !unseen(path);
  const deadline = optional.signal;
  let partial = truncated;
  const limited: { error?: PreviewFailure } = {};
  const onReadFailure = (error: unknown): void => {
    partial = true;
    if (isRateLimit(error)) {
      limited.error ??= error;
      optional.abort();
    }
  };

  const limit = optionalReadLimiter(deadline, onReadFailure);
  const nativePaths = NATIVE_MANIFEST_PATHS.filter(readable);
  const records = new Map<string, Record<string, unknown>>();
  const nativeSources = (): {
    claude: Record<string, unknown> | undefined;
    codex: Record<string, unknown> | undefined;
    fallback: Record<string, unknown>;
    sources: Record<string, unknown>[];
  } => {
    const claude = records.get('.claude-plugin/plugin.json');
    const codex = records.get('.codex-plugin/plugin.json');
    return {
      claude,
      codex,
      fallback: {},
      sources: nativePaths.map((path) => records.get(path)).filter(isRecord),
    };
  };
  const unreadNativeManifests = (): string[] =>
    NATIVE_MANIFEST_PATHS.filter(
      (path) => unseen(path) || (listed.has(path) && !records.has(path)),
    );
  const contentReaders = ({
    claude,
    codex,
    sources,
    fallback,
  }: ReturnType<typeof nativeSources>): Record<string, unknown>[] => {
    const providerManifestUnread = unreadNativeManifests().some(
      (path) =>
        path === '.claude-plugin/plugin.json' ||
        path === '.codex-plugin/plugin.json',
    );
    return claude || codex || providerManifestUnread
      ? sources
      : [...sources, fallback];
  };
  const memberPaths = paths.filter(
    (path) => !emptyFiles.has(path) && !symlinks.has(path),
  );
  const memberUnseen = unseen;
  const unresolvedMembers =
    MEMBER_ROOTS.some(unseen) ||
    listed.has('SKILL.md') ||
    unseen('SKILL.md') ||
    paths.some((path) => {
      const [root, name, ...rest] = path.split('/');
      if (root === 'skills' && name !== undefined)
        return memberUnseen(`skills/${name}/SKILL.md`);
      return (
        (root === 'commands' || root === 'agents') &&
        rest.length === 0 &&
        path.endsWith('.md') &&
        memberUnseen(path)
      );
    });
  const skillMembers = matches(memberPaths, SKILL_MEMBER);
  const commandMembers = matches(memberPaths, COMMAND_MEMBER);
  const agentMembers = matches(memberPaths, AGENT_MEMBER);

  const configFiles = new Map<string, string>();
  const configRecords = new Map<string, Record<string, unknown>>();
  const bomConfigs = new Set<string>();
  const readManifests = Promise.all(
    nativePaths.map(async (path): Promise<void> => {
      if (deadline.aborted) return;
      try {
        const manifest = parseJson(
          await fetchText(rawFileUrl(source, path), MAX_MANIFEST_BYTES, {
            deadline,
            keepBom: true,
          }),
        );
        if (isRecord(manifest)) records.set(path, manifest);
      } catch (error) {
        onReadFailure(error);
      }
    }),
  );
  const readConfigs = async (): Promise<void> => {
    await readManifests;

    const wanted = new Set<string>();
    if (readable(DEFAULT_CONFIG_PATHS.hooks))
      wanted.add(DEFAULT_CONFIG_PATHS.hooks);
    const { claude, codex, sources, fallback } = nativeSources();
    for (const source of claude || codex ? sources : [fallback, ...sources])
      for (const key of CONFIG_KEYS) {
        const config = configSource(key, source[key]);
        if (config && 'paths' in config)
          for (const path of config.paths) if (readable(path)) wanted.add(path);
      }
    if (wanted.size > MAX_CONFIG_FILES) partial = true;
    await Promise.all(
      [...wanted].slice(0, MAX_CONFIG_FILES).map((path) =>
        limit(READ_PRIORITY.config, async (): Promise<void> => {
          const raw = await fetchText(
            rawFileUrl(source, path),
            MAX_MANIFEST_BYTES,
            { deadline, keepBom: true },
          );
          const bom = raw.startsWith(BOM);
          const text = bom ? raw.slice(BOM.length) : raw;
          const record = parseJson(text);
          if (isRecord(record)) {
            configFiles.set(path, text);
            configRecords.set(path, record);
            if (bom) bomConfigs.add(path);
          } else {
            partial = true;
          }
        }),
      ),
    );
  };

  const memberFiles = MEMBER_KINDS.map(({ type, root, layout }) => ({
    type,
    root,
    files: paths
      .flatMap((path) => {
        const fallback = possibleMemberName(path, root, symlinks.has(path));
        if (fallback === undefined) return [];
        const seen = !memberUnseen(path);
        if (seen && emptyFiles.has(path)) return [];
        return [
          { path, fallback, readable: seen && layout.pattern.test(path) },
        ];
      })
      .sort(
        (a, b) =>
          a.fallback.localeCompare(b.fallback) || a.path.localeCompare(b.path),
      ),
  }));
  const appTargets = (): { path: string; fallback: string }[] => {
    const declared = new Set(
      contentReaders(nativeSources()).flatMap(
        (reader) =>
          previewAppMembers(
            reader.apps,
            listed,
            markdownByParent,
            emptyFiles,
            unseen,
          )?.members.map(({ file }) => file) ?? [],
      ),
    );
    return paths
      .filter(
        (path) =>
          declared.has(path) &&
          APP_FILE_PATTERN.test(path) &&
          readable(path) &&
          !symlinks.has(path),
      )
      .map((path) => ({ path, fallback: markdownMemberName(path) }));
  };
  const linkParents = new Set(
    [...symlinks].map((link) =>
      link.slice(0, Math.max(0, link.lastIndexOf('/'))).toLowerCase(),
    ),
  );
  const skillScanMayFail = (value: unknown): boolean => {
    const configured = configuredMemberPaths(value);
    return (configured.length > 0 ? configured : ['skills']).some((entry) => {
      const root = pluginPathEntry(entry);
      if ('unresolved' in root) return root.unresolved === 'unread';
      return (
        truncated ||
        (root.path !== '' && unseen(root.path)) ||
        linkParents.has(root.path.toLowerCase())
      );
    });
  };
  const shownKindsOf = (
    readers: readonly Record<string, unknown>[],
  ): Set<string> =>
    new Set(
      MEMBER_KINDS.filter(({ type, root }) =>
        readers.some(
          (reader) =>
            readsDefaultMemberRoot(reader[root], root) &&
            !(type === 'skill' && skillScanMayFail(reader[root])),
        ),
      ).map(({ type }) => type),
    );
  const memberHeads = new Map<
    string,
    { readonly name: string; readonly description: string } | null
  >();
  const readHeads = (
    targets: readonly { path: string; fallback: string }[],
  ): Promise<void[]> =>
    Promise.all(
      targets.map((target) =>
        limit(READ_PRIORITY.description, async (): Promise<void> => {
          const response = await fetchResponse(
            rawFileUrl(source, target.path),
            deadline,
          );
          const { body, truncated } = await readPrefix(
            response,
            MAX_MEMBER_FILE_BYTES,
            true,
          );
          if (!body && !truncated) {
            memberHeads.set(target.path, null);
            return;
          }
          const frontMatter = readCatalogScannerFrontmatter(body, !truncated);
          if (!frontMatter) return;
          memberHeads.set(target.path, {
            name:
              typeof frontMatter.name === 'string' && frontMatter.name
                ? frontMatter.name
                : target.fallback,
            description:
              typeof frontMatter.description === 'string'
                ? frontMatter.description
                : '',
          });
        }),
      ),
    );
  const readMemberHeads = async (): Promise<void> => {
    await readManifests;
    const shown = shownKindsOf(contentReaders(nativeSources()));
    const targets = [
      ...memberFiles
        .filter(({ type }) => shown.has(type))
        .flatMap(({ files }) => files)
        .filter(({ readable }) => readable),
      ...appTargets(),
    ];
    if (targets.length > MAX_DESCRIPTION_FILES) partial = true;
    await readHeads(targets.slice(0, MAX_DESCRIPTION_FILES));
  };

  let readme: PluginManifestPreview['readme'];
  const readReadme = async (): Promise<void> => {
    const regular = paths.filter((candidate) => !symlinks.has(candidate));
    const path =
      regular.find((candidate) => candidate === 'README.md') ??
      regular.find((candidate) => README_PATTERN.test(candidate));
    if (!path) return;
    await limit(READ_PRIORITY.readme, async (): Promise<void> => {
      const response = await fetchResponse(rawFileUrl(source, path), deadline);
      readme = await readPrefix(
        response,
        PLUGIN_MANIFEST_PREVIEW_README_MAX_LENGTH,
      );
    });
  };

  await Promise.all([readReadme(), readMemberHeads(), readConfigs()]);
  if (limited.error) throw limited.error;
  const unreadPublisherManifests = unreadNativeManifests();
  const readConfig = (
    reader: ConfigKey | 'modules',
    path: string,
  ):
    | { readonly state: 'read'; readonly record: Record<string, unknown> }
    | { readonly state: 'absent' | 'unread' } => {
    if (unseen(path)) return { state: 'unread' };
    if (!listed.has(path)) return { state: 'absent' };
    const record = configRecords.get(path);
    if (
      !record ||
      (reader !== 'modules' &&
        bomConfigs.has(path) &&
        configHolds(reader, record))
    )
      return { state: 'unread' };
    return { state: 'read', record };
  };
  const mcpFiles = new Map(
    [...configFiles].filter(
      ([path]) => readConfig('mcpServers', path).state === 'read',
    ),
  );
  partial ||= deadline.aborted || unreadPublisherManifests.length > 0;
  const { claude, codex, fallback, sources } = nativeSources();
  const publisherManifests: PublisherPluginManifest[] = [];
  for (const path of nativePaths) {
    const manifest = records.get(path);
    if (manifest) publisherManifests.push({ path, manifest });
  }

  const buildEvidence = (
    source: Record<string, unknown>,
  ): PreviewFacetEvidence => {
    const manifest: ClaudePluginManifest = {};
    let complete =
      !unresolvedMembers &&
      unreadPublisherManifests.length === 0 &&
      !CUSTOM_ROOT_KEYS.some((key) => overridesMemberRoot(source[key]));
    const unreadKeys = new Set<ConfigKey>();
    const configs = (key: ConfigKey): Record<string, unknown>[] => {
      const config = configSource(key, source[key]);
      if (!config) {
        complete = false;
        unreadKeys.add(key);
        if (key === 'mcpServers') manifest.mcpServers = {};
        return [];
      }
      if ('inline' in config) {
        manifest[key] = config.inline;
        return [config.inline];
      }
      manifest[key] = [...config.paths];
      if (config.entries.some((entry) => 'unresolved' in entry))
        complete = false;
      if (
        config.entries.some(
          (entry) => 'unresolved' in entry && entry.unresolved === 'unread',
        )
      )
        unreadKeys.add(key);
      return config.paths.flatMap((path) => {
        const read = readConfig(key, path);
        if (read.state === 'read') return [read.record];
        if (read.state === 'unread') unreadKeys.add(key);
        if (config.required || read.state === 'unread') complete = false;
        return [];
      });
    };
    const hookConfigs = configs('hooks');
    const mods = readConfig('modules', DEFAULT_CONFIG_PATHS.hooks);
    if (
      mods.state === 'unread' ||
      (mods.state === 'read' && !modulesWellFormed(mods.record))
    )
      complete = false;
    if (unseen('.app.json')) complete = false;
    const mcpListed = configs('mcpServers').flatMap((config) =>
      Object.values(isRecord(config.mcpServers) ? config.mcpServers : config),
    );
    const unsettledMcpEndpoints = new Set<string>();
    const mcpConfig = configSource('mcpServers', source.mcpServers);
    let mcpConfigUnread = mcpConfig === null;
    if (mcpConfig && 'entries' in mcpConfig) {
      const lastDefinition = new Map<string, number>();
      let lastUnread = -1;
      const lastPosition = new Map<string, number>();
      mcpConfig.entries.forEach((entry, index) => {
        if ('path' in entry) lastPosition.set(entry.path, index);
        else if (entry.unresolved === 'unread') lastUnread = index;
      });
      for (const [path, index] of lastPosition) {
        const read = readConfig('mcpServers', path);
        if (read.state === 'read') {
          const { record } = read;
          const servers = isRecord(record.mcpServers)
            ? record.mcpServers
            : record;
          for (const [name, definition] of Object.entries(servers))
            if (isRecord(definition))
              lastDefinition.set(
                name,
                Math.max(index, lastDefinition.get(name) ?? -1),
              );
        } else if (read.state === 'unread') {
          lastUnread = Math.max(lastUnread, index);
        }
      }
      for (const [name, index] of lastDefinition)
        if (index < lastUnread) unsettledMcpEndpoints.add(name);
      mcpConfigUnread = lastUnread >= 0;
    }
    const lspEntries = configs('lspServers').flatMap((config) =>
      Object.entries(config),
    );
    const lspStartable = (definition: unknown): boolean =>
      isRecord(definition) &&
      typeof definition.command === 'string' &&
      definition.command.trim().length > 0;
    const lspArgsKnown = (definition: unknown): boolean =>
      !isRecord(definition) ||
      !Array.isArray(definition.args) ||
      definition.args.every((arg) => typeof arg === 'string');
    const lspNames = new Set(
      lspEntries.flatMap(([name, definition]) =>
        lspStartable(definition) ? [name] : [],
      ),
    );
    const apps = previewAppMembers(
      source.apps,
      listed,
      markdownByParent,
      emptyFiles,
      unseen,
    );
    if (!apps?.complete) complete = false;
    let appsUnknown = !apps?.complete;
    const appNames = (apps?.members ?? []).flatMap(({ file }) => {
      const head = memberHeads.get(file);
      if (head === undefined) {
        appsUnknown = true;
        return [];
      }
      return head ? [{ file, name: head.name }] : [];
    });
    const inventory = buildPluginMemberInventory({
      files: configFiles,
      manifest: { ...manifest, mcpServers: {} },
      skillRootMode: 'children-only',
    });
    const mcpDefinitions = Object.entries(
      readPluginMcpServerMap(mcpFiles, manifest),
    );
    const mcpEndpoints = new Map<
      string,
      PluginManifestPreviewMcpServer | null
    >();
    const mcp = mcpDefinitions.flatMap(([name, definition]) => {
      const member = previewMcpServerMember(name, definition);
      mcpEndpoints.set(
        name,
        unsettledMcpEndpoints.has(name)
          ? null
          : previewMcpEndpoint(name, definition),
      );
      return member
        ? [{ member, harnesses: pluginMcpServerLoadableHarnesses(definition) }]
        : [];
    });
    return {
      complete:
        complete &&
        hookConfigs.every(hooksWellFormed) &&
        mcpListed.every(isRecord) &&
        mcp.length === mcpDefinitions.length &&
        mcpDefinitionsOk(mcpDefinitions.map(([, definition]) => definition)) &&
        lspEntries.length === inventory.lspServers.length &&
        lspEntries.every(([, definition]) => lspStartable(definition)),
      rootApp: listed.has('.app.json'),
      inventory: {
        skills: skillMembers.map((name) => ({ name })),
        commands: commandMembers.map((name) => ({ name })),
        agents: agentMembers.map((name) => ({ name })),
        apps: apps?.members ?? [],
        hooks: inventory.hooks,
        mods: inventory.mods ?? [],
        mcpServers: mcp.map(({ member }) => member),
        lspServers: inventory.lspServers.filter(({ name }) =>
          lspNames.has(name),
        ),
      },
      cursorSkillCount: skillMembers.length,
      cursorMissingSkills: false,
      mcpHarnesses: mcp.map(({ harnesses }) => harnesses),
      mcpEndpoints,
      mcpConfigUnread,
      appsUnknown,
      appNames,
      configUnread:
        unreadKeys.has('hooks') ||
        unreadKeys.has('lspServers') ||
        mods.state === 'unread' ||
        !lspEntries.every(([, definition]) => lspArgsKnown(definition)),
      hookCount: hookConfigs.reduce(
        (count, config) => count + scannedHookCount(config),
        0,
      ),
    };
  };
  const evidenceOf = new Map<Record<string, unknown>, PreviewFacetEvidence>();
  const evidence = (source: Record<string, unknown>): PreviewFacetEvidence => {
    const known = evidenceOf.get(source);
    if (known) return known;
    const built = buildEvidence(source);
    evidenceOf.set(source, built);
    return built;
  };
  const facets =
    claude || codex
      ? {
          ...(claude ? { claude: evidence(claude) } : {}),
          ...(codex ? { codex: evidence(codex) } : {}),
        }
      : { [provider]: evidence(fallback) };
  const memberReaders = contentReaders({ claude, codex, sources, fallback });
  const readerEvidence = [...new Set(memberReaders.map(evidence))];
  if (
    readerEvidence.some(
      ({ mcpConfigUnread, appsUnknown, configUnread }) =>
        mcpConfigUnread || appsUnknown || configUnread,
    )
  )
    partial = true;
  const shownKinds = shownKindsOf(memberReaders);
  interface FolderIndex {
    readonly childrenOf: ReadonlyMap<string, readonly string[]>;
    readonly skillFilesIn: ReadonlyMap<string, readonly string[]>;
  }
  let folderIndex: FolderIndex | undefined;
  const indexFolders = (): FolderIndex => {
    if (folderIndex) return folderIndex;
    const childrenOf = new Map<string, string[]>();
    const skillFilesIn = new Map<string, string[]>();
    const push = (
      index: Map<string, string[]>,
      key: string,
      path: string,
    ): void => {
      const known = index.get(key);
      if (known) known.push(path);
      else index.set(key, [path]);
    };
    for (const path of paths) {
      const lower = path.toLowerCase();
      const slash = lower.lastIndexOf('/');
      push(childrenOf, slash < 0 ? '' : lower.slice(0, slash), path);
      if (slash > 0 && lower.slice(slash + 1) === 'skill.md') {
        const above = lower.lastIndexOf('/', slash - 1);
        push(skillFilesIn, above < 0 ? '' : lower.slice(0, above), path);
      }
    }
    folderIndex = { childrenOf, skillFilesIn };
    return folderIndex;
  };
  const configuredRootMembers = (
    folder: string,
    type: 'skill' | 'command' | 'agent',
  ): { readonly path: string; readonly fallback: string }[] => {
    const { childrenOf, skillFilesIn } = indexFolders();
    const key = folder.toLowerCase();
    const children = childrenOf.get(key) ?? [];
    const found =
      type === 'skill'
        ? [
            ...(skillFilesIn.get(key) ?? []).map((path) => ({
              path,
              fallback: posix.basename(posix.dirname(path)),
            })),
            ...children
              .filter((path) => symlinks.has(path))
              .map((path) => ({ path, fallback: posix.basename(path) })),
          ]
        : [
            ...children.filter((path) => path.endsWith('.md')),
            ...(listed.has(folder) && folder.endsWith('.md') ? [folder] : []),
          ].map((path) => ({ path, fallback: markdownMemberName(path) }));
    return found.filter(
      ({ path }) => memberUnseen(path) || !emptyFiles.has(path),
    );
  };
  const listedNames = (values: readonly string[]): string[] => {
    const shown = capped(values);
    if (new Set(values).size > shown.length) partial = true;
    return shown;
  };
  const listedDefinitions = (
    definitions: readonly { readonly key: string; readonly name: string }[],
  ): string[] => {
    const nameByKey = new Map(
      definitions.map(({ key, name }) => [key, name] as const),
    );
    if (new Set(nameByKey.values()).size < nameByKey.size) partial = true;
    return listedNames([...nameByKey.values()]);
  };
  const configuredFolders = (
    type: 'skill' | 'command' | 'agent',
    root: string,
  ): {
    readonly unknown: boolean;
    readonly members: { readonly path: string; readonly fallback: string }[];
  } => {
    let unknown = false;
    const members: { readonly path: string; readonly fallback: string }[] = [];
    const counted = new Set<string>();
    for (const reader of memberReaders)
      for (const entry of configuredMemberPaths(reader[root])) {
        const folder = pluginPathEntry(entry);
        if ('unresolved' in folder) {
          if (folder.unresolved === 'unread') unknown = true;
          continue;
        }
        if (folder.path === root || counted.has(folder.path)) continue;
        counted.add(folder.path);
        if (folder.path !== '' && unseen(folder.path)) {
          unknown = true;
          continue;
        }
        members.push(...configuredRootMembers(folder.path, type));
      }
    return { unknown, members };
  };
  const memberNames: Record<string, string[]> = {};
  const descriptions: Record<string, string> = {};
  for (const { type, root, files } of memberFiles) {
    const configured = configuredFolders(type, root);
    if (!shownKinds.has(type)) {
      memberNames[type] = [];
      if (
        (files.length > 0 &&
          memberReaders.some((reader) =>
            readsDefaultMemberRoot(reader[root], root),
          )) ||
        configured.unknown ||
        configured.members.length > 0 ||
        (type === 'skill' &&
          memberReaders.some((reader) => skillScanMayFail(reader[root])))
      )
        partial = true;
      continue;
    }
    const holders = new Map<string, number>();
    const hold = (name: string): void => {
      holders.set(name, (holders.get(name) ?? 0) + 1);
    };
    const heads: { readonly name: string; readonly description: string }[] = [];
    for (const { path, fallback } of files) {
      const head = memberHeads.get(path);
      if (head === null) continue;
      hold(head ? head.name : fallback);
      if (head) heads.push(head);
    }
    const unknownFolder = unseen(root) || configured.unknown;
    const usual = new Set(files.map(({ path }) => path));
    for (const { path, fallback } of configured.members)
      if (!usual.has(path)) {
        usual.add(path);
        hold(fallback);
      }
    const shown = listedNames(heads.map(({ name }) => name));
    memberNames[type] = shown;
    let held = 0;
    for (const count of holders.values()) held += count;
    if (unknownFolder || held > heads.length) partial = true;
    if (new Set(heads.map(({ name }) => name)).size < heads.length)
      partial = true;
    if (unknownFolder) continue;
    const shownNames = new Set(shown);
    for (const { name, description } of heads)
      if (shownNames.has(name) && holders.get(name) === 1 && description.trim())
        descriptions[`${type}:${name}`] = oneLine(description);
  }
  const hooks = readerEvidence.some(({ hookCount }) => hookCount > 0);
  const apps = listedDefinitions(
    readerEvidence.flatMap(({ appNames }) =>
      appNames.map(({ file, name }) => ({ key: file, name })),
    ),
  );
  const rootApp = listed.has('.app.json');
  if (unseen('.app.json')) partial = true;
  const modFiles = new Map<string, Set<string>>();
  for (const { inventory } of readerEvidence)
    for (const { hooksFile, module } of inventory.mods) {
      const files = modFiles.get(module) ?? new Set<string>();
      files.add(hooksFile);
      modFiles.set(module, files);
    }
  if ([...modFiles.values()].some((files) => files.size > 1)) partial = true;
  const mods = listedNames([...modFiles.keys()]);
  const lspServers = listedDefinitions(
    readerEvidence.flatMap(({ inventory }) =>
      inventory.lspServers.map(({ name, command, args }) => ({
        key: JSON.stringify([name, command, args ?? []]),
        name,
      })),
    ),
  );
  const mcpServerNames = listedNames(
    readerEvidence.flatMap(({ mcpEndpoints }) => [...mcpEndpoints.keys()]),
  );
  const mcpServers = readerEvidence.some(
    ({ mcpEndpoints }) => mcpEndpoints.size > 0,
  );
  const named = new Set(mcpServerNames);
  const endpoints = new Map<string, PluginManifestPreviewMcpServer | null>();
  let unreadAbove = false;
  const settleEndpoints = ({ mcpEndpoints }: PreviewFacetEvidence): void => {
    for (const [name, server] of mcpEndpoints)
      if (named.has(name) && !endpoints.has(name))
        endpoints.set(name, unreadAbove ? null : server);
  };
  for (const path of NATIVE_MANIFEST_PATHS) {
    const record = records.get(path);
    if (record) {
      const facet = evidence(record);
      settleEndpoints(facet);
      if (facet.mcpConfigUnread) unreadAbove = true;
    } else if (unreadPublisherManifests.includes(path)) unreadAbove = true;
  }
  readerEvidence.forEach(settleEndpoints);
  const mcpServerEndpoints = mcpServerNames.flatMap((name) => {
    const server = endpoints.get(name);
    return server ? [server] : [];
  });
  const compatibility = classifyHarnessCompatibility({
    kind: 'plugin',
    publisherManifests,
    unreadPublisherManifests,
    facets,
  });
  return {
    partial,
    preview: {
      ...(compatibility ? { compatibility } : {}),
      ...(partial ? { partial: true } : {}),
      skills: memberNames.skill ?? [],
      commands: memberNames.command ?? [],
      agents: memberNames.agent ?? [],
      ...(apps.length > 0 ? { apps } : {}),
      ...(rootApp ? { rootApp } : {}),
      ...(mods.length > 0 ? { mods } : {}),
      ...(lspServers.length > 0 ? { lspServers } : {}),
      hooks,
      mcpServers,
      mcpServerNames,
      ...(mcpServerEndpoints.length > 0 ? { mcpServerEndpoints } : {}),
      ...(readme ? { readme } : {}),
      ...(Object.keys(descriptions).length > 0 ? { descriptions } : {}),
    },
  };
}

function cached(key: string): Promise<PluginManifestPreviewResult> | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.result;
}

interface Settled {
  readonly result: PluginManifestPreviewResult;
  readonly ttl: number;
}

function remember(
  key: string,
  settled: Promise<Settled>,
): Promise<PluginManifestPreviewResult> {
  const now = Date.now();
  for (const [known, { expiresAt }] of cache)
    if (expiresAt <= now) cache.delete(known);
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const result = settled.then((value) => value.result);
  const entry: CacheEntry = { result, expiresAt: Infinity };
  cache.set(key, entry);
  void settled.then(({ result: value, ttl }) => {
    entry.expiresAt = Date.now() + ttl;
    if (!value.ok || value.preview.partial === true) entry.failed = true;
  });
  return result;
}

async function previewCheckoutReadme(
  checkout: string,
  sourcePath: string,
): Promise<PluginManifestPreviewResult> {
  if (!isAbsolute(checkout) || !sourcePath)
    return { ok: false, reason: 'unsupported_source' };
  try {
    const limit = PLUGIN_MANIFEST_PREVIEW_README_MAX_LENGTH;
    const readme = await withContainedFile(
      checkout,
      resolve(checkout, sourcePath, 'README.md'),
      async (file) => {
        const bytes = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(
            bytes,
            length,
            bytes.length - length,
            length,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        const truncated = length > limit;
        const raw = new TextDecoder().decode(
          bytes.subarray(0, Math.min(length, limit)),
          { stream: truncated },
        );
        const frontMatter = FRONT_MATTER_PATTERN.exec(raw);
        const body = frontMatter
          ? raw.slice(frontMatter[0].length).replace(/^\r?\n/, '')
          : raw;
        return { body, ...(truncated ? { truncated: true } : {}) };
      },
    );
    return {
      ok: true,
      preview: {
        skills: [],
        commands: [],
        agents: [],
        hooks: false,
        mcpServers: false,
        mcpServerNames: [],
        readme,
      },
    };
  } catch {
    return { ok: false, reason: 'unsupported_source' };
  }
}

export async function previewPluginManifest(
  marketplaceId: string,
  pluginName: string,
  {
    retry = false,
    revision,
  }: { readonly retry?: boolean; readonly revision?: string } = {},
): Promise<PluginManifestPreviewResult> {
  if (revision !== undefined && !isPluginRevision(revision))
    return { ok: false, reason: 'unsupported_source' };
  const catalog = await loadMarketplacesCacheOnly();
  if (!catalog.success || !catalog.data)
    return { ok: false, reason: 'unavailable' };
  const marketplace = catalog.data.marketplaces.find(
    (candidate) => candidate.id === marketplaceId,
  );
  const plugin = marketplace?.plugins.find(
    (candidate) => candidate.name === pluginName,
  );
  if (!marketplace || !plugin) return { ok: false, reason: 'not_found' };
  if (!plugin.externalSource) {
    if (revision !== undefined)
      return { ok: false, reason: 'unsupported_source' };
    const provider = plugin.facets.claude ? 'claude' : 'codex';
    const status = marketplace.providerStatus?.[provider];
    const checkout =
      status?.state === 'valid' && status.installLocation
        ? status.installLocation
        : marketplace.installLocation;
    return previewCheckoutReadme(checkout, plugin.sourcePath);
  }
  if (!allowsAutomaticCall('marketplace.manifest-preview'))
    return { ok: false, reason: 'unavailable' };
  const listed = resolvePreviewSource(plugin.externalSource);
  if (!listed) return { ok: false, reason: 'unsupported_source' };
  const source =
    revision === undefined ? listed : { repo: listed.repo, ref: revision };
  const provider =
    plugin.providerSupport.claude === 'none' &&
    plugin.providerSupport.codex !== 'none'
      ? 'codex'
      : 'claude';
  const key = `${source.repo}@${source.ref}:${provider}`;
  if (retry && cache.get(key)?.failed) cache.delete(key);
  return (
    cached(key) ??
    remember(
      key,
      buildPreview(source, provider).then(
        ({ preview, partial }): Settled => ({
          result: { ok: true, preview },
          ttl: partial ? FAILURE_TTL_MS : SUCCESS_TTL_MS,
        }),
        (error: unknown): Settled => ({
          result: {
            ok: false,
            reason:
              error instanceof PreviewFailure ? error.reason : 'unavailable',
          },
          ttl: isRateLimit(error)
            ? Math.min(
                FAILURE_TTL_MS,
                Math.max(0, rateLimitedUntil - Date.now()),
              )
            : FAILURE_TTL_MS,
        }),
      ),
    )
  );
}
