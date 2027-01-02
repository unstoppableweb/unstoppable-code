import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import type {
  MarketplaceManifest,
  MarketplacePluginEntry,
} from '@canopy/execution-engine/types/plugins';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import {
  isCuratedCatalogKey,
  isCuratedSkillFilePath,
  type CuratedPluginContentResponse,
  type CuratedPluginEntry,
} from '@canopy/protocol/plugin-catalog';
import {
  getCuratedPluginsMarketplaceDir,
  getCuratedPluginsStagingDir,
  getCuratedPluginsSyncLockFilePath,
} from '../lib/paths';
import { isPathInside } from '../lib/path-safety';
import {
  curatedPluginDisplay,
  CURATED_DISPLAY_FILE,
} from './curated-plugin-display';
import {
  resolveCuratedMcpCatalogForSync,
  type CuratedMcpCatalogResolution,
} from '../mcp/curated-catalog';
import {
  fetchCuratedPluginContent,
  fetchCuratedPluginsForSync,
} from './curated-plugin-catalog';

export const CURATED_PLUGIN_SYNC_TTL_MS = 5 * 60_000;

const LOCK_VERSION = 1;

const MARKETPLACE_MANIFEST_VERSION = '1.0.0';

const MAX_LAST_ERROR_LENGTH = 1_000;

export interface CuratedPluginSyncResult {
  status: 'skipped' | 'synced' | 'noop';
  added: string[];
  changed: string[];
  removed: string[];
  errors: Array<{ key: string; message: string }>;
}

interface CuratedPluginSyncLockEntry {
  contentHash: string;
  version?: string;
  syncedAt: string;
  files: Record<string, string>;
  curatedMcpKeys: string[];
}

interface CuratedPluginSyncLockFile {
  version: typeof LOCK_VERSION;
  syncedAt: string;
  lastError?: string;
  failedKeys?: string[];
  plugins: Record<string, CuratedPluginSyncLockEntry>;
}

interface GeneratedClaudeMarketplaceManifest extends MarketplaceManifest {
  name: string;
  version: string;
  description: string;
  metadata: { description: string };
  owner: { name: string };
}

interface GeneratedClaudePluginManifest {
  name: string;
  version?: string;
  description: string;
  author?: { name: string };
  homepage?: string;
  mcpServers?: string;
}

interface GeneratedCodexMarketplacePluginEntry {
  tryNowPrompt?: string;
  name: string;
  source: { source: 'local'; path: string };
  policy: { installation: 'AVAILABLE'; authentication: 'ON_INSTALL' };
  category?: string;
  author?: { name: string };
}

interface GeneratedCodexMarketplaceManifest {
  name: string;
  interface: { displayName: string };
  plugins: GeneratedCodexMarketplacePluginEntry[];
}

interface PreservedMarketplaceEntries {
  claude: Map<string, MarketplacePluginEntry>;
  codex: Map<string, GeneratedCodexMarketplacePluginEntry>;
}

interface GeneratedCodexPluginManifest extends GeneratedClaudePluginManifest {
  skills?: string;
  interface: { displayName: string };
}

interface GeneratedPluginMcpServer {
  type: 'http';
  url: string;
  curated: { key: string };
}

interface StagedPlugin {
  dir: string;
  lockEntry: CuratedPluginSyncLockEntry;
}

let syncChain: Promise<unknown> = Promise.resolve();
let lastSuccessfulSyncAtMs: number | null = null;
let lastSyncFailed = false;

export async function recoverCuratedPluginPromotions(): Promise<void> {
  const next = syncChain.then(() => recoverInterruptedPromotions());
  syncChain = next.catch(() => undefined);
  return next;
}

export function getCuratedPluginMarketplaceName(): string {
  return `${BRAND.internalName}-curated`;
}

export async function syncCuratedPlugins(options?: {
  force?: boolean;
}): Promise<CuratedPluginSyncResult> {
  const force = options?.force === true;
  const next = syncChain.then(() => runSync(force));
  syncChain = next.catch(() => undefined);
  return next;
}

async function runSync(force: boolean): Promise<CuratedPluginSyncResult> {
  const result: CuratedPluginSyncResult = {
    status: 'noop',
    added: [],
    changed: [],
    removed: [],
    errors: [],
  };
  let committing = false;
  try {
    if (
      !force &&
      lastSuccessfulSyncAtMs !== null &&
      Date.now() - lastSuccessfulSyncAtMs < CURATED_PLUGIN_SYNC_TTL_MS
    ) {
      return result;
    }

    const catalog = await fetchCuratedPluginsForSync();
    if (!catalog) {
      lastSyncFailed = true;
      result.status = 'skipped';
      return result;
    }

    await syncCatalog(catalog.plugins, result, () => {
      committing = true;
    });
    lastSyncFailed = result.status === 'skipped';
    if (!lastSyncFailed) lastSuccessfulSyncAtMs = Date.now();
    return result;
  } catch (error) {
    lastSyncFailed = true;
    result.status = committing ? 'synced' : 'noop';
    result.errors.push({ key: '(sync)', message: errorMessage(error) });
    return result;
  }
}

async function syncCatalog(
  plugins: CuratedPluginEntry[],
  result: CuratedPluginSyncResult,
  markCommitting: () => void,
): Promise<void> {
  await recoverInterruptedPromotions();
  const marketplaceDir = getCuratedPluginsMarketplaceDir();
  const entries = collectSafeEntries(plugins, result);
  const mcpResolution = await resolveCuratedMcpServers(entries);
  if (mcpResolution.status === 'unavailable') {
    for (const entry of entries) {
      if (entry.mcpServers.length > 0) {
        result.errors.push({
          key: entry.key,
          message: 'Curated MCP catalog unavailable; plugin sync deferred',
        });
      }
    }
    result.status = 'skipped';
    return;
  }

  const lock = await readLock();
  await sweepStagingDir();

  const materialized = new Set<string>();
  const added: CuratedPluginEntry[] = [];
  const changed: CuratedPluginEntry[] = [];
  for (const entry of entries) {
    const previous = getOwn(lock.plugins, entry.key);
    if (!previous) {
      added.push(entry);
      continue;
    }
    const dirExists = await isDirectory(join(marketplaceDir, entry.key));
    if (dirExists) {
      materialized.add(entry.key);
    }
    if (
      previous.contentHash !== entry.contentHash ||
      !dirExists ||
      !(await materializedPluginMatches(entry, previous, mcpResolution))
    ) {
      changed.push(entry);
    }
  }
  const catalogKeys = new Set(entries.map((entry) => entry.key));
  const removed = Object.keys(lock.plugins).filter(
    (key) => !catalogKeys.has(key),
  );

  const nothingMaterialized =
    entries.length === 0 &&
    Object.keys(lock.plugins).length === 0 &&
    !(await isDirectory(marketplaceDir));
  if (nothingMaterialized) {
    return;
  }

  const staged = new Map<string, StagedPlugin>();
  const syncedAt = new Date().toISOString();
  for (const entry of [...added, ...changed]) {
    try {
      staged.set(
        entry.key,
        await stagePlugin(entry, mcpResolution.byKey, syncedAt),
      );
    } catch (error) {
      result.errors.push({ key: entry.key, message: errorMessage(error) });
    }
  }

  const preservedEntries = await readPreservedMarketplaceEntries();
  const preCommitOverrides = selectPreservedMarketplaceEntries(
    preservedEntries,
    new Set(preCommitEntryKeys(materialized, entries)),
  );
  const failedExistingKeys = new Set(
    changed
      .filter((entry) => materialized.has(entry.key) && !staged.has(entry.key))
      .map((entry) => entry.key),
  );
  const finalOverrides = selectPreservedMarketplaceEntries(
    preservedEntries,
    failedExistingKeys,
  );

  const finalEntries = entries.filter(
    (entry) => staged.has(entry.key) || materialized.has(entry.key),
  );
  const preCommitEntries = entries.filter((entry) =>
    materialized.has(entry.key),
  );

  const desiredLock = buildLock(
    finalEntries,
    lock,
    staged,
    syncedAt,
    result.errors,
  );
  const manifestsUpToDate = await marketplaceManifestsMatch(
    finalEntries,
    finalOverrides,
  );
  const lockUpToDate =
    lock.lastError === undefined &&
    stableStringify(desiredLock.plugins) === stableStringify(lock.plugins);
  if (
    removed.length === 0 &&
    staged.size === 0 &&
    result.errors.length === 0 &&
    manifestsUpToDate &&
    lockUpToDate
  ) {
    return;
  }

  markCommitting();
  await writeMarketplaceManifests(preCommitEntries, preCommitOverrides);
  for (const key of removed) {
    await removePluginDir(key);
  }
  for (const [key, plugin] of Array.from(staged.entries())) {
    await promoteStagedPlugin(key, plugin.dir);
  }
  await writeMarketplaceManifests(finalEntries, finalOverrides);
  await writeLock(desiredLock);

  result.status = 'synced';
  result.removed = [...removed];
  for (const entry of added) {
    if (staged.has(entry.key)) result.added.push(entry.key);
  }
  for (const entry of changed) {
    if (staged.has(entry.key)) result.changed.push(entry.key);
  }
}

function isSafeCatalogKey(value: string): boolean {
  return isCuratedCatalogKey(value);
}

function collectSafeEntries(
  plugins: CuratedPluginEntry[],
  result: CuratedPluginSyncResult,
): CuratedPluginEntry[] {
  const seen = new Set<string>();
  const entries: CuratedPluginEntry[] = [];
  for (const plugin of plugins) {
    if (!isSafeCatalogKey(plugin.key)) {
      result.errors.push({
        key: plugin.key,
        message: 'Unsupported plugin key',
      });
      continue;
    }
    if (seen.has(plugin.key)) continue;
    seen.add(plugin.key);
    entries.push(plugin);
  }
  return entries;
}

async function resolveCuratedMcpServers(
  entries: CuratedPluginEntry[],
): Promise<{
  status: CuratedMcpCatalogResolution['status'];
  byKey: Map<string, CuratedMcpServerEntry>;
}> {
  const byKey = new Map<string, CuratedMcpServerEntry>();
  if (!entries.some((entry) => entry.mcpServers.length > 0)) {
    return { status: 'verified', byKey };
  }
  const resolution = await resolveCuratedMcpCatalogForSync();
  if (resolution.status === 'unavailable') {
    return { status: 'unavailable', byKey };
  }
  for (const server of resolution.catalog.servers) {
    byKey.set(server.key, server);
  }
  return { status: 'verified', byKey };
}

function buildPluginMcpServers(
  entry: CuratedPluginEntry,
  mcpByKey: Map<string, CuratedMcpServerEntry>,
): Record<string, GeneratedPluginMcpServer> {
  const servers: Record<string, GeneratedPluginMcpServer> = {};
  for (const key of [...entry.mcpServers].sort()) {
    const server = mcpByKey.get(key);
    if (!server) continue;
    servers[key] = { type: 'http', url: server.url, curated: { key } };
  }
  return servers;
}

function renderPluginMcpJson(
  servers: Record<string, GeneratedPluginMcpServer>,
): string | null {
  if (Object.keys(servers).length === 0) return null;
  return renderJson({ mcpServers: servers });
}

async function materializedMcpConfigMatches(
  entry: CuratedPluginEntry,
  resolution: Awaited<ReturnType<typeof resolveCuratedMcpServers>>,
): Promise<boolean> {
  if (resolution.status === 'unavailable') return true;
  const desired = renderPluginMcpJson(
    buildPluginMcpServers(entry, resolution.byKey),
  );
  const actual = await readTextFile(
    join(getCuratedPluginsMarketplaceDir(), entry.key, '.mcp.json'),
  );
  return desired === actual;
}

async function materializedPluginMatches(
  entry: CuratedPluginEntry,
  lockEntry: CuratedPluginSyncLockEntry,
  resolution: Awaited<ReturnType<typeof resolveCuratedMcpServers>>,
): Promise<boolean> {
  const expectedFiles = new Map<string, string>();
  for (const skill of entry.skills) {
    for (const file of skill.files) {
      expectedFiles.set(`skills/${skill.key}/${file.path}`, file.sha256);
    }
  }
  if (Object.keys(lockEntry.files).length !== expectedFiles.size) return false;

  const pluginDir = join(getCuratedPluginsMarketplaceDir(), entry.key);
  const display = renderJson(curatedPluginDisplay(entry));
  for (const provider of ['claude', 'codex']) {
    if (
      (await readTextFile(
        join(pluginDir, `.${provider}-plugin`, CURATED_DISPLAY_FILE),
      )) !== display
    )
      return false;
  }
  for (const [relativePath, expectedSha256] of Array.from(
    expectedFiles.entries(),
  )) {
    if (lockEntry.files[relativePath] !== expectedSha256) return false;
    const target = join(pluginDir, ...relativePath.split('/'));
    if (!isPathInside(pluginDir, target)) return false;
    const actual = await readTextFile(target);
    if (actual === null || sha256Utf8(actual) !== expectedSha256) return false;
  }

  if (!(await materializedMcpConfigMatches(entry, resolution))) return false;
  const hasMcpServers =
    renderPluginMcpJson(buildPluginMcpServers(entry, resolution.byKey)) !==
    null;
  const claudeManifest = await readTextFile(
    join(pluginDir, '.claude-plugin', 'plugin.json'),
  );
  if (
    claudeManifest !==
    renderJson(buildClaudePluginManifest(entry, hasMcpServers))
  ) {
    return false;
  }
  const codexManifest = await readTextFile(
    join(pluginDir, '.codex-plugin', 'plugin.json'),
  );
  return (
    codexManifest === renderJson(buildCodexPluginManifest(entry, hasMcpServers))
  );
}

async function stagePlugin(
  entry: CuratedPluginEntry,
  mcpByKey: Map<string, CuratedMcpServerEntry>,
  syncedAt: string,
): Promise<StagedPlugin> {
  const content = await fetchCuratedPluginContent(entry.key);
  if (!content) {
    throw new Error('Failed to download plugin content');
  }
  verifyPluginContent(entry, content);

  const dir = join(
    getCuratedPluginsStagingDir(),
    `${entry.key}-${randomUUID()}`,
  );
  try {
    const files = await writeStagedSkills(dir, entry, content);
    const mcpServers = buildPluginMcpServers(entry, mcpByKey);
    await writeStagedManifests(dir, entry, mcpServers);
    return {
      dir,
      lockEntry: {
        contentHash: entry.contentHash,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
        syncedAt,
        files,
        curatedMcpKeys: [...entry.mcpServers],
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function verifyPluginContent(
  entry: CuratedPluginEntry,
  content: CuratedPluginContentResponse,
): void {
  if (content.key !== entry.key) {
    throw new Error('Content response is for a different plugin');
  }
  if (content.contentHash !== entry.contentHash) {
    throw new Error('Content response hash does not match the catalog');
  }
  const contentSkills = new Map(
    content.skills.map((skill) => [skill.key, skill]),
  );
  for (const skill of entry.skills) {
    if (!isSafeCatalogKey(skill.key)) {
      throw new Error(`Unsupported skill key "${skill.key}"`);
    }
    const contentSkill = contentSkills.get(skill.key);
    if (!contentSkill) {
      throw new Error(`Missing content for skill "${skill.key}"`);
    }
    if (contentSkill.contentHash !== skill.contentHash) {
      throw new Error(`Content hash mismatch for skill "${skill.key}"`);
    }
    const unsafeFile = skill.files.find(
      (file) => !isCuratedSkillFilePath(file.path),
    );
    if (unsafeFile) {
      throw new Error(`Unsupported skill file path "${unsafeFile.path}"`);
    }
    const contentFiles = new Map(
      contentSkill.files.map((file) => [file.path, file]),
    );
    for (const file of skill.files) {
      const contentFile = contentFiles.get(file.path);
      if (!contentFile) {
        throw new Error(`Missing content for "${skill.key}/${file.path}"`);
      }
      if (contentFile.sha256 !== file.sha256) {
        throw new Error(
          `Manifest/content sha256 mismatch for "${skill.key}/${file.path}"`,
        );
      }
      if (sha256Utf8(contentFile.content) !== file.sha256) {
        throw new Error(
          `sha256 verification failed for "${skill.key}/${file.path}"`,
        );
      }
      if (Buffer.byteLength(contentFile.content, 'utf8') !== file.size) {
        throw new Error(
          `Size verification failed for "${skill.key}/${file.path}"`,
        );
      }
    }
  }
}

async function writeStagedSkills(
  dir: string,
  entry: CuratedPluginEntry,
  content: CuratedPluginContentResponse,
): Promise<Record<string, string>> {
  const contentSkills = new Map(
    content.skills.map((skill) => [skill.key, skill]),
  );
  const files: Record<string, string> = {};
  for (const skill of entry.skills) {
    const contentSkill = contentSkills.get(skill.key);
    if (!contentSkill) continue;
    const contentFiles = new Map(
      contentSkill.files.map((file) => [file.path, file]),
    );
    for (const file of skill.files) {
      const contentFile = contentFiles.get(file.path);
      if (!contentFile) continue;
      const relativePath = `skills/${skill.key}/${file.path}`;
      const target = join(dir, 'skills', skill.key, ...file.path.split('/'));
      if (!isPathInside(dir, target)) {
        throw new Error(`Refusing to write outside the plugin: "${file.path}"`);
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contentFile.content, 'utf8');
      files[relativePath] = file.sha256;
    }
  }
  return files;
}

async function writeStagedManifests(
  dir: string,
  entry: CuratedPluginEntry,
  mcpServers: Record<string, GeneratedPluginMcpServer>,
): Promise<void> {
  const mcpJson = renderPluginMcpJson(mcpServers);
  if (mcpJson !== null) {
    await writeTextFile(join(dir, '.mcp.json'), mcpJson);
  }
  await writeTextFile(
    join(dir, '.claude-plugin', 'plugin.json'),
    renderJson(buildClaudePluginManifest(entry, mcpJson !== null)),
  );
  await writeTextFile(
    join(dir, '.codex-plugin', 'plugin.json'),
    renderJson(buildCodexPluginManifest(entry, mcpJson !== null)),
  );
  const display = renderJson(curatedPluginDisplay(entry));
  for (const provider of ['claude', 'codex']) {
    await writeTextFile(
      join(dir, `.${provider}-plugin`, CURATED_DISPLAY_FILE),
      display,
    );
  }
}

function buildClaudePluginManifest(
  entry: CuratedPluginEntry,
  hasMcpServers: boolean,
): GeneratedClaudePluginManifest {
  return {
    name: entry.key,
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    description: entry.shortDescription,
    ...(entry.authorName !== undefined
      ? { author: { name: entry.authorName } }
      : {}),
    ...(entry.docsUrl !== undefined ? { homepage: entry.docsUrl } : {}),
    ...(hasMcpServers ? { mcpServers: './.mcp.json' } : {}),
  };
}

function buildCodexPluginManifest(
  entry: CuratedPluginEntry,
  hasMcpServers: boolean,
): GeneratedCodexPluginManifest {
  return {
    ...buildClaudePluginManifest(entry, hasMcpServers),
    ...(entry.skills.length > 0 ? { skills: './skills/' } : {}),
    interface: { displayName: entry.name },
  };
}

function buildClaudeMarketplaceEntry(
  entry: CuratedPluginEntry,
): MarketplacePluginEntry {
  return {
    name: entry.key,
    ...(entry.tryNowPrompt !== undefined
      ? { tryNowPrompt: entry.tryNowPrompt }
      : {}),
    description: entry.shortDescription,
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    source: `./${entry.key}`,
    ...(entry.categories[0] !== undefined
      ? { category: entry.categories[0] }
      : {}),
    ...(entry.authorName !== undefined
      ? { author: { name: entry.authorName } }
      : {}),
    ...(entry.docsUrl !== undefined ? { homepage: entry.docsUrl } : {}),
    ...(entry.recommended === true ? { recommended: true } : {}),
  };
}

function buildCodexMarketplaceEntry(
  entry: CuratedPluginEntry,
): GeneratedCodexMarketplacePluginEntry {
  return {
    name: entry.key,
    source: { source: 'local', path: `./${entry.key}` },
    ...(entry.tryNowPrompt !== undefined
      ? { tryNowPrompt: entry.tryNowPrompt }
      : {}),
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    ...(entry.categories[0] !== undefined
      ? { category: entry.categories[0] }
      : {}),
    ...(entry.authorName !== undefined
      ? { author: { name: entry.authorName } }
      : {}),
  };
}

function buildClaudeMarketplaceManifest(
  entries: CuratedPluginEntry[],
  overrides: Map<string, MarketplacePluginEntry> = new Map(),
): GeneratedClaudeMarketplaceManifest {
  return {
    name: getCuratedPluginMarketplaceName(),
    version: MARKETPLACE_MANIFEST_VERSION,
    description: `Curated plugin marketplace for ${BRAND.displayName}.`,
    metadata: {
      description: `Curated plugins synced from the ${BRAND.displayName} catalog.`,
    },
    owner: { name: BRAND.displayName },
    plugins: entries.map(
      (entry) => overrides.get(entry.key) ?? buildClaudeMarketplaceEntry(entry),
    ),
  };
}

function buildCodexMarketplaceManifest(
  entries: CuratedPluginEntry[],
  overrides: Map<string, GeneratedCodexMarketplacePluginEntry> = new Map(),
): GeneratedCodexMarketplaceManifest {
  return {
    name: getCuratedPluginMarketplaceName(),
    interface: { displayName: `${BRAND.displayName} Curated Marketplace` },
    plugins: entries.map(
      (entry) => overrides.get(entry.key) ?? buildCodexMarketplaceEntry(entry),
    ),
  };
}

function getClaudeMarketplaceManifestPath(): string {
  return join(
    getCuratedPluginsMarketplaceDir(),
    '.claude-plugin',
    'marketplace.json',
  );
}

function getCodexMarketplaceManifestPath(): string {
  return join(
    getCuratedPluginsMarketplaceDir(),
    '.agents',
    'plugins',
    'marketplace.json',
  );
}

async function marketplaceManifestsMatch(
  entries: CuratedPluginEntry[],
  overrides?: PreservedMarketplaceEntries,
): Promise<boolean> {
  const claude = await readTextFile(getClaudeMarketplaceManifestPath());
  if (
    claude !==
    renderJson(buildClaudeMarketplaceManifest(entries, overrides?.claude))
  ) {
    return false;
  }
  const codex = await readTextFile(getCodexMarketplaceManifestPath());
  return (
    codex ===
    renderJson(buildCodexMarketplaceManifest(entries, overrides?.codex))
  );
}

async function writeMarketplaceManifests(
  entries: CuratedPluginEntry[],
  overrides?: PreservedMarketplaceEntries,
): Promise<void> {
  const claudePath = getClaudeMarketplaceManifestPath();
  const claude = renderJson(
    buildClaudeMarketplaceManifest(entries, overrides?.claude),
  );
  if ((await readTextFile(claudePath)) !== claude) {
    await writeTextFile(claudePath, claude);
  }
  const codexPath = getCodexMarketplaceManifestPath();
  const codex = renderJson(
    buildCodexMarketplaceManifest(entries, overrides?.codex),
  );
  if ((await readTextFile(codexPath)) !== codex) {
    await writeTextFile(codexPath, codex);
  }
}

function isClaudeMarketplacePluginEntry(
  value: unknown,
): value is MarketplacePluginEntry {
  if (!isRecord(value) || typeof value.name !== 'string') return false;
  if (typeof value.source === 'string') return true;
  return (
    isRecord(value.source) &&
    typeof value.source.source === 'string' &&
    typeof value.source.url === 'string'
  );
}

function isCodexMarketplacePluginEntry(
  value: unknown,
): value is GeneratedCodexMarketplacePluginEntry {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    isRecord(value.source) &&
    value.source.source === 'local' &&
    typeof value.source.path === 'string' &&
    isRecord(value.policy) &&
    value.policy.installation === 'AVAILABLE' &&
    value.policy.authentication === 'ON_INSTALL'
  );
}

async function readMarketplaceEntries<T extends { name: string }>(
  filePath: string,
  isEntry: (value: unknown) => value is T,
): Promise<Map<string, T>> {
  const entries = new Map<string, T>();
  const raw = await readTextFile(filePath);
  if (raw === null) return entries;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.plugins)) return entries;
    for (const plugin of parsed.plugins) {
      if (isEntry(plugin)) {
        entries.set(plugin.name, plugin);
      }
    }
  } catch {
    return entries;
  }
  return entries;
}

async function readPreservedMarketplaceEntries(): Promise<PreservedMarketplaceEntries> {
  const [claude, codex] = await Promise.all([
    readMarketplaceEntries(
      getClaudeMarketplaceManifestPath(),
      isClaudeMarketplacePluginEntry,
    ),
    readMarketplaceEntries(
      getCodexMarketplaceManifestPath(),
      isCodexMarketplacePluginEntry,
    ),
  ]);
  return { claude, codex };
}

function selectPreservedMarketplaceEntries(
  entries: PreservedMarketplaceEntries,
  keys: Set<string>,
): PreservedMarketplaceEntries {
  const select = <T>(source: Map<string, T>): Map<string, T> =>
    new Map(Array.from(source.entries()).filter(([key]) => keys.has(key)));
  return { claude: select(entries.claude), codex: select(entries.codex) };
}

function preCommitEntryKeys(
  materialized: Set<string>,
  entries: CuratedPluginEntry[],
): string[] {
  return entries
    .filter((entry) => materialized.has(entry.key))
    .map((entry) => entry.key);
}

function emptyLock(): CuratedPluginSyncLockFile {
  return { version: LOCK_VERSION, syncedAt: '', plugins: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function normalizeLockEntry(value: unknown): CuratedPluginSyncLockEntry | null {
  if (!isRecord(value)) return null;
  const { contentHash, version, syncedAt, files, curatedMcpKeys } = value;
  if (typeof contentHash !== 'string' || contentHash.length === 0) return null;
  if (typeof syncedAt !== 'string') return null;
  const normalizedFiles: Record<string, string> = {};
  if (isRecord(files)) {
    for (const [path, sha256] of Object.entries(files)) {
      if (typeof sha256 === 'string' && isCuratedSkillFilePath(path)) {
        normalizedFiles[path] = sha256;
      }
    }
  }
  return {
    contentHash,
    ...(typeof version === 'string' ? { version } : {}),
    syncedAt,
    files: normalizedFiles,
    curatedMcpKeys: Array.isArray(curatedMcpKeys)
      ? curatedMcpKeys.filter((key): key is string => typeof key === 'string')
      : [],
  };
}

async function readLock(): Promise<CuratedPluginSyncLockFile> {
  const raw = await readTextFile(getCuratedPluginsSyncLockFilePath());
  if (raw === null) return emptyLock();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyLock();
  }
  if (!isRecord(parsed) || parsed.version !== LOCK_VERSION) return emptyLock();
  const plugins: Record<string, CuratedPluginSyncLockEntry> = {};
  if (isRecord(parsed.plugins)) {
    for (const [key, value] of Object.entries(parsed.plugins)) {
      if (!isSafeCatalogKey(key)) continue;
      const entry = normalizeLockEntry(value);
      if (entry) plugins[key] = entry;
    }
  }
  return {
    version: LOCK_VERSION,
    syncedAt: typeof parsed.syncedAt === 'string' ? parsed.syncedAt : '',
    ...(typeof parsed.lastError === 'string'
      ? { lastError: parsed.lastError }
      : {}),
    ...(Array.isArray(parsed.failedKeys) && {
      failedKeys: parsed.failedKeys.filter((key) => typeof key === 'string'),
    }),
    plugins,
  };
}

export async function curatedCatalogDropped(key: string): Promise<boolean> {
  const lock = await readLock();
  const { syncedAt, lastError = '', failedKeys, plugins } = lock;
  const name = key.toLowerCase();
  const isKey = (each: string): boolean => each.toLowerCase() === name;
  const mayHaveFailed = failedKeys
    ? failedKeys.some(isKey)
    : lastError.length >= MAX_LAST_ERROR_LENGTH ||
      lastError.toLowerCase().includes(`${name}: `);
  return (
    !lastSyncFailed &&
    syncedAt.length > 0 &&
    !mayHaveFailed &&
    !Object.keys(plugins).some(isKey)
  );
}

function buildLock(
  finalEntries: CuratedPluginEntry[],
  previous: CuratedPluginSyncLockFile,
  staged: Map<string, StagedPlugin>,
  syncedAt: string,
  errors: Array<{ key: string; message: string }>,
): CuratedPluginSyncLockFile {
  const plugins: Record<string, CuratedPluginSyncLockEntry> = {};
  for (const key of finalEntries.map((entry) => entry.key).sort()) {
    const entry = staged.get(key)?.lockEntry ?? getOwn(previous.plugins, key);
    if (entry) plugins[key] = entry;
  }
  const lastError = errors
    .map((error) => `${error.key}: ${error.message}`)
    .join('; ')
    .slice(0, MAX_LAST_ERROR_LENGTH);
  return {
    version: LOCK_VERSION,
    syncedAt,
    ...(lastError.length > 0
      ? { lastError, failedKeys: errors.map((error) => error.key) }
      : {}),
    plugins,
  };
}

async function writeLock(lock: CuratedPluginSyncLockFile): Promise<void> {
  const filePath = getCuratedPluginsSyncLockFilePath();
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  await writeFile(tmpPath, renderJson(lock), 'utf8');
  await rename(tmpPath, filePath);
}

async function removePluginDir(key: string): Promise<void> {
  const marketplaceDir = getCuratedPluginsMarketplaceDir();
  const dir = join(marketplaceDir, key);
  if (!isSafeCatalogKey(key) || !isPathInside(marketplaceDir, dir)) return;
  await rm(dir, { recursive: true, force: true });
}

function promotionBackupRoot(): string {
  return join(dirname(getCuratedPluginsMarketplaceDir()), 'promotion-backups');
}

function promotionBackupDir(key: string): string {
  return join(promotionBackupRoot(), key);
}

async function recoverInterruptedPromotions(): Promise<void> {
  const backupRoot = promotionBackupRoot();
  let keys: string[] = [];
  try {
    keys = await readdir(backupRoot);
  } catch {
    return;
  }
  const marketplaceDir = getCuratedPluginsMarketplaceDir();
  for (const key of keys) {
    if (!isSafeCatalogKey(key)) continue;
    const backupDir = promotionBackupDir(key);
    const liveDir = join(marketplaceDir, key);
    if (await isDirectory(liveDir)) {
      await rm(backupDir, { recursive: true, force: true });
      continue;
    }
    await mkdir(marketplaceDir, { recursive: true });
    await rename(backupDir, liveDir);
  }
}

async function promoteStagedPlugin(
  key: string,
  stagedDir: string,
): Promise<void> {
  const marketplaceDir = getCuratedPluginsMarketplaceDir();
  const liveDir = join(marketplaceDir, key);
  const backupRoot = promotionBackupRoot();
  const backupDir = promotionBackupDir(key);
  await mkdir(backupRoot, { recursive: true });
  await rm(backupDir, { recursive: true, force: true });

  const hadLiveDirectory = await isDirectory(liveDir);
  if (hadLiveDirectory) {
    await rename(liveDir, backupDir);
  }
  try {
    await rename(stagedDir, liveDir);
  } catch (error) {
    if (hadLiveDirectory) {
      await rm(liveDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      try {
        await rename(backupDir, liveDir);
      } catch (rollbackError) {
        throw new Error(
          `${errorMessage(error)}; failed to restore previous plugin: ${errorMessage(rollbackError)}`,
        );
      }
    }
    throw error;
  }
  if (hadLiveDirectory) {
    await rm(backupDir, { recursive: true, force: true });
  }
}

async function sweepStagingDir(): Promise<void> {
  const stagingDir = getCuratedPluginsStagingDir();
  let names: string[] = [];
  try {
    names = await readdir(stagingDir);
  } catch {
    return;
  }
  for (const name of names) {
    await rm(join(stagingDir, name), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Utf8(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
