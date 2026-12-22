import { isUtf8 } from 'node:buffer';
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type {
  CatalogPluginsCache,
  CoreTemplateShareDocumentBuildParams,
  CoreTemplateShareDocumentBuildResult,
  CoreTemplateSharePluginRef,
} from '@canopy/protocol/canopy-core';
import {
  buildShareablePluginRef,
  getShareablePluginRefKey,
  normalizeShareablePluginRef,
  type ShareablePluginRef,
  type ShareablePluginSource,
} from '@canopy/protocol/plugins';
import {
  BUILT_IN_SKILL_SOURCE_ID,
  CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/skills';
import { MAX_WORKSPACE_TEMPLATE_MCP_SERVER_REFS } from '@canopy/protocol/workspace-templates';
import { getSkillSourceDirectoryName } from '../catalog/invocable-inventory-helpers';
import { parseSkillLock } from '../catalog/skill-lock-read';
import { SKILL_STORE_MAX_FILE_BYTES } from '../catalog/skill-store-reads';
import { isPathInside, withContainedFile } from '../path-safety';

const SKILLS_DIR = 'skills';
const LOCK_FILE = 'skills-lock.json';
const SKILL_FILE = 'SKILL.md';
const MAX_LOCK_BYTES = 8 * 1024 * 1024;
const LEGACY_ACCOUNT_MCP_REF_PREFIX = 'account:';
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const GITHUB_REPOSITORY = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

export interface CoworkTemplateBuildCollection {
  readonly skills: readonly {
    readonly sourceId: string;
    readonly skillName: string;
  }[];
  readonly plugins: readonly {
    readonly marketplaceId: string;
    readonly pluginName: string;
  }[];
  readonly mcpServers: readonly {
    readonly serverId: string;
    readonly configId: string;
  }[];
}

export interface CoworkTemplateBuildAccountMcpConnection {
  readonly id: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly kind: 'CURATED' | 'CUSTOM';
}

export interface CoworkTemplateBuildSkillRow {
  readonly sourceId: string;
  readonly name: string;
  readonly shareableSource?: ShareablePluginSource;
}

export interface CoworkTemplateBuildPorts {
  readonly loadCollection: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<CoworkTemplateBuildCollection | null>;
  readonly loadAccountConnections: (
    signal?: AbortSignal,
  ) => Promise<readonly CoworkTemplateBuildAccountMcpConnection[]>;
  readonly loadMarketplaces: () => Promise<CatalogPluginsCache['marketplaces']>;
  readonly loadSkills?: () => Promise<readonly CoworkTemplateBuildSkillRow[]>;
  readonly filterStoredSkillContexts?: (
    rows: readonly CoworkTemplateBuildSkillRow[],
    signal?: AbortSignal,
  ) => Promise<readonly CoworkTemplateBuildSkillRow[]>;
  readonly readRawCustomSkill?: (skillName: string) => Promise<string>;
}

export interface DefaultSkillReaderOptions {
  readonly dataRoot: string;
  readonly bundledSkillsDir?: string;
  readonly platform: NodeJS.Platform;
}

function parseShareableGitHubSource(
  sourceUrl: string | null | undefined,
): string | undefined {
  const trimmed = (sourceUrl ?? '').trim();
  if (trimmed.length === 0) return undefined;
  let owner: string;
  let repo: string;
  if (trimmed.includes('://')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      !GITHUB_HOSTS.has(url.hostname.toLowerCase())
    ) {
      return undefined;
    }
    const segments = url.pathname.split('/').filter((part) => part !== '');
    if (segments.length !== 2) return undefined;
    owner = segments[0] ?? '';
    repo = (segments[1] ?? '').replace(/\.git$/i, '');
  } else {
    const segments = trimmed.split('/');
    if (segments.length !== 2) return undefined;
    owner = segments[0] ?? '';
    repo = (segments[1] ?? '').replace(/\.git$/i, '');
  }
  if (!GITHUB_OWNER.test(owner) || !GITHUB_REPOSITORY.test(repo)) {
    return undefined;
  }
  return `${owner}/${repo}`;
}

function isSafeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}

function isSafeSkillName(name: string, platform: NodeJS.Platform): boolean {
  return (
    isSafeSegment(name) &&
    !name.startsWith('.') &&
    (platform !== 'win32' ||
      (!/[<>:"|?*]|[. ]$/.test(name) &&
        !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)))
  );
}

async function readContainedUtf8File(
  rootDir: string,
  targetPath: string,
  maxBytes: number,
): Promise<string | null> {
  if (!isPathInside(rootDir, targetPath)) return null;
  try {
    return await withContainedFile(rootDir, targetPath, async (handle) => {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.alloc(Math.min(Math.max(stat.size, 1), 64 * 1024));
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) return null;
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      const combined = Buffer.concat(chunks, total);
      if (!isUtf8(combined) || combined.subarray(0, 8192).includes(0)) {
        return null;
      }
      return combined.toString('utf8');
    });
  } catch {
    return null;
  }
}

async function hasContainedSkillFile(
  rootDir: string,
  skillDir: string,
): Promise<boolean> {
  const skillMdPath = join(skillDir, SKILL_FILE);
  if (!isPathInside(rootDir, skillMdPath)) return false;
  try {
    const dirStat = await lstat(skillDir);
    if (!dirStat.isDirectory()) return false;
    return await withContainedFile(rootDir, skillMdPath, async (handle) => {
      const stat = await handle.stat();
      return stat.isFile();
    });
  } catch {
    return false;
  }
}

/**
 * Reads a custom skill's raw `SKILL.md` from `<dataRoot>/skills/<customDir>/<skillName>/SKILL.md`
 * strictly within the custom skills directory without following symlinks.
 */
export async function readDaemonCustomRawSkill(
  options: Pick<DefaultSkillReaderOptions, 'dataRoot' | 'platform'>,
  skillName: string,
): Promise<string> {
  if (!isSafeSkillName(skillName, options.platform)) {
    throw new Error('Invalid skill id.');
  }
  const skillsRoot = join(options.dataRoot, SKILLS_DIR);
  const customDirName = getSkillSourceDirectoryName(
    CUSTOM_SKILL_SOURCE_ID,
    options.platform,
  );
  const customRoot = join(skillsRoot, customDirName);
  const targetPath = join(customRoot, skillName, SKILL_FILE);
  const content = await readContainedUtf8File(
    customRoot,
    targetPath,
    SKILL_STORE_MAX_FILE_BYTES,
  );
  if (content === null) {
    throw new Error(`Skill not found: ${CUSTOM_SKILL_SOURCE_ID}/${skillName}`);
  }
  return content;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    throw reason;
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  throw error;
}

/**
 * Loads non-custom shareable skills (installed lock-backed skills + bundled
 * built-in skills) read-only from `<dataRoot>/skills` and `bundledSkillsDir`.
 */
export async function loadDaemonShareableSkills(
  options: DefaultSkillReaderOptions,
  signal?: AbortSignal,
): Promise<CoworkTemplateBuildSkillRow[]> {
  throwIfAborted(signal);
  const skillsRoot = join(options.dataRoot, SKILLS_DIR);
  const results: CoworkTemplateBuildSkillRow[] = [];

  // 1. Lock-backed installed skills (v2 lock; absent lock means zero installed).
  const lockText = await readContainedUtf8File(
    skillsRoot,
    join(skillsRoot, LOCK_FILE),
    MAX_LOCK_BYTES,
  );
  throwIfAborted(signal);
  const lock = parseSkillLock(lockText);
  if (lock.state === 'current') {
    for (const row of lock.rows) {
      throwIfAborted(signal);
      const sourceId =
        typeof row.entrySourceId === 'string'
          ? row.entrySourceId
          : row.sourceId;
      if (sourceId === CUSTOM_SKILL_SOURCE_ID) continue;
      if (
        !isSafeSegment(sourceId) ||
        !isSafeSkillName(row.skillName, options.platform)
      ) {
        continue;
      }
      const sourceDir = getSkillSourceDirectoryName(sourceId, options.platform);
      const skillDir = join(skillsRoot, sourceDir, row.skillName);
      if (!(await hasContainedSkillFile(skillsRoot, skillDir))) continue;
      const entry = lock.entries.get(row.key);
      let shareableSource: ShareablePluginSource | undefined;
      if (sourceId === BUILT_IN_SKILL_SOURCE_ID) {
        shareableSource = { type: 'builtin', id: 'app' };
      } else if (row.sourceType === 'github' && isJsonRecord(entry)) {
        const sourceUrl =
          typeof entry.sourceUrl === 'string' ? entry.sourceUrl : undefined;
        const repo = parseShareableGitHubSource(sourceUrl);
        if (repo) {
          shareableSource = { type: 'github', repo };
        }
      }
      results.push({
        sourceId,
        name: row.skillName,
        ...(shareableSource ? { shareableSource } : {}),
      });
    }
  }

  // 2. Bundled built-in skills.
  const bundledDir = options.bundledSkillsDir;
  if (bundledDir !== undefined && isAbsolute(bundledDir)) {
    throwIfAborted(signal);
    const resolvedBundled = resolve(bundledDir);
    let entries: Dirent[];
    try {
      entries = await readdir(resolvedBundled, {
        withFileTypes: true,
        encoding: 'utf8',
      });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      throwIfAborted(signal);
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
      if (!isSafeSkillName(entry.name, options.platform)) continue;
      if (
        !(await hasContainedSkillFile(
          resolvedBundled,
          join(resolvedBundled, entry.name),
        ))
      ) {
        continue;
      }
      results.push({
        sourceId: BUILT_IN_SKILL_SOURCE_ID,
        name: entry.name,
        shareableSource: { type: 'builtin', id: 'app' },
      });
    }
  }

  return results;
}

function matchAccountMcpConnection(
  ref: { readonly serverId: string; readonly configId: string },
  connections: readonly CoworkTemplateBuildAccountMcpConnection[],
): CoworkTemplateBuildAccountMcpConnection | undefined {
  if (ref.serverId.startsWith(LEGACY_ACCOUNT_MCP_REF_PREFIX)) {
    const legacyId = ref.serverId.slice(LEGACY_ACCOUNT_MCP_REF_PREFIX.length);
    return connections.find(
      (connection) =>
        connection.id === legacyId && connection.configId === ref.configId,
    );
  }
  const kind = ref.serverId.startsWith('custom:') ? 'CUSTOM' : 'CURATED';
  return connections.find(
    (connection) =>
      connection.kind === kind &&
      connection.serverKey === ref.serverId &&
      connection.configId === ref.configId,
  );
}

function toPortableSkillRef(
  ref: { readonly sourceId: string; readonly skillName: string },
  skills: readonly CoworkTemplateBuildSkillRow[],
): ShareablePluginRef | undefined {
  if (ref.sourceId === CUSTOM_SKILL_SOURCE_ID) return undefined;
  const skill = skills.find(
    (candidate) =>
      candidate.sourceId === ref.sourceId && candidate.name === ref.skillName,
  );
  if (!skill?.shareableSource) return undefined;
  try {
    return normalizeShareablePluginRef({
      type: 'skill',
      source: skill.shareableSource,
      skill_name: skill.name,
    });
  } catch {
    return undefined;
  }
}

function toPortablePluginRef(
  ref: { readonly marketplaceId: string; readonly pluginName: string },
  marketplaces: CatalogPluginsCache['marketplaces'],
): ShareablePluginRef | undefined {
  const marketplace = marketplaces.find(
    (candidate) => candidate.id === ref.marketplaceId,
  );
  const plugin = marketplace?.plugins.find(
    (candidate) => candidate.name === ref.pluginName,
  );
  return marketplace && plugin
    ? buildShareablePluginRef(plugin, marketplace, (sourceUrl) =>
        parseShareableGitHubSource(sourceUrl),
      )
    : undefined;
}

/**
 * Builds a portable `SharedWorkspaceTemplateDocument` (`version: 2`) on the
 * core daemon, matching `buildDesktopWorkspaceTemplateDocument` semantics:
 * - Expands Collections (recording missing ones in `omitted.unresolvedRefs`)
 * - Maps account MCP connections (recording device/over-cap servers in `omitted.mcpServers`)
 * - Inlines custom skills' raw `SKILL.md` content
 * - Resolves non-custom skills (after optional resource-context filtering) and
 *   non-Codex plugins to portable shareable refs.
 */
export async function buildCoworkTemplateDocument(
  params: CoreTemplateShareDocumentBuildParams,
  ports: CoworkTemplateBuildPorts,
  defaults: DefaultSkillReaderOptions,
  signal?: AbortSignal,
): Promise<CoreTemplateShareDocumentBuildResult> {
  throwIfAborted(signal);
  const selections = params.defaultPluginSelections ?? {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };

  const collections = await Promise.all(
    selections.collectionIds.map(async (id) => ({
      id,
      collection: await ports.loadCollection(id, signal),
    })),
  );
  throwIfAborted(signal);

  const skillSelections = new Map(
    selections.skillRefs.map((ref) => [
      `${ref.sourceId}/${ref.skillName}`,
      ref,
    ]),
  );
  const pluginSelections = new Map(
    selections.pluginRefs.map((ref) => [
      `${ref.marketplaceId}/${ref.pluginName}`,
      ref,
    ]),
  );
  const unresolved = new Set<string>();
  const selectedMcpServers = [...(selections.mcpServerRefs ?? [])];

  for (const { id, collection } of collections) {
    if (!collection) {
      unresolved.add(`collection:${id}`);
      continue;
    }
    for (const ref of collection.skills) {
      skillSelections.set(`${ref.sourceId}/${ref.skillName}`, ref);
    }
    for (const ref of collection.plugins) {
      pluginSelections.set(`${ref.marketplaceId}/${ref.pluginName}`, ref);
    }
    selectedMcpServers.push(...collection.mcpServers);
  }

  const accountConnections =
    selectedMcpServers.length > 0
      ? await ports.loadAccountConnections(signal)
      : [];
  throwIfAborted(signal);
  const mcpServerRefs = new Map<
    string,
    { serverId: string; configId: string }
  >();
  let deviceMcpServers = false;
  for (const ref of selectedMcpServers) {
    const connection = matchAccountMcpConnection(ref, accountConnections);
    if (
      !connection ||
      (!mcpServerRefs.has(connection.id) &&
        mcpServerRefs.size >= MAX_WORKSPACE_TEMPLATE_MCP_SERVER_REFS)
    ) {
      deviceMcpServers = true;
      continue;
    }
    mcpServerRefs.set(connection.id, {
      serverId: connection.serverKey,
      configId: connection.configId,
    });
  }

  const selectedSkills = Array.from(skillSelections.values());
  const hasNonCustomSkills = selectedSkills.some(
    (ref) => ref.sourceId !== CUSTOM_SKILL_SOURCE_ID,
  );
  let referencedNonCustomRows: CoworkTemplateBuildSkillRow[] = [];
  if (hasNonCustomSkills) {
    const rawSkills = ports.loadSkills
      ? await ports.loadSkills()
      : await loadDaemonShareableSkills(defaults, signal);
    throwIfAborted(signal);
    // Filter only the loaded rows referenced by skillSelections so we do not
    // make unnecessary cloud reauthorization calls for unrelated skills.
    referencedNonCustomRows = rawSkills.filter(
      (row) =>
        row.sourceId !== CUSTOM_SKILL_SOURCE_ID &&
        skillSelections.has(`${row.sourceId}/${row.name}`),
    );
  }
  const customSkillRows: CoworkTemplateBuildSkillRow[] = selectedSkills
    .filter((ref) => ref.sourceId === CUSTOM_SKILL_SOURCE_ID)
    .map((ref) => ({
      sourceId: ref.sourceId,
      name: ref.skillName,
    }));
  const rowsToFilter = [...referencedNonCustomRows, ...customSkillRows];
  const filteredSkills =
    rowsToFilter.length > 0 && ports.filterStoredSkillContexts
      ? await ports.filterStoredSkillContexts(rowsToFilter, signal)
      : rowsToFilter;
  throwIfAborted(signal);
  const allowedCustomSkillKeys = new Set(
    filteredSkills
      .filter((row) => row.sourceId === CUSTOM_SKILL_SOURCE_ID)
      .map((row) => `${row.sourceId}/${row.name}`),
  );

  const marketplaces =
    pluginSelections.size > 0 ? await ports.loadMarketplaces() : [];
  throwIfAborted(signal);

  const plugins = new Map<string, CoreTemplateSharePluginRef>();
  const customSkills = new Map<
    string,
    { clientKey: string; name: string; rawSkill: string }
  >();
  const readCustomSkill =
    ports.readRawCustomSkill ??
    ((skillName: string): Promise<string> =>
      readDaemonCustomRawSkill(defaults, skillName));

  for (const ref of selectedSkills) {
    throwIfAborted(signal);
    const localKey = `${ref.sourceId}/${ref.skillName}`;
    if (ref.sourceId === CUSTOM_SKILL_SOURCE_ID) {
      if (!allowedCustomSkillKeys.has(localKey)) {
        unresolved.add(`skill:${localKey}`);
        continue;
      }
      try {
        customSkills.set(localKey, {
          clientKey: localKey,
          name: ref.skillName,
          rawSkill: await readCustomSkill(ref.skillName),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        unresolved.add(`skill:${localKey}`);
      }
      continue;
    }
    const portable = toPortableSkillRef(ref, filteredSkills);
    if (!portable) {
      unresolved.add(`skill:${localKey}`);
      continue;
    }
    plugins.set(getShareablePluginRefKey(portable), portable);
  }

  for (const ref of Array.from(pluginSelections.values())) {
    const portable = toPortablePluginRef(ref, marketplaces);
    if (!portable || portable.type === 'codex_plugin') {
      unresolved.add(`plugin:${ref.marketplaceId}/${ref.pluginName}`);
      continue;
    }
    plugins.set(getShareablePluginRefKey(portable), portable);
  }

  return {
    document: {
      version: 2,
      name: params.name,
      description: params.description ?? '',
      ...(params.color === undefined ? {} : { color: params.color }),
      instructions: params.instructions,
      plugins: Array.from(plugins.values()),
      customSkills: Array.from(customSkills.values()),
      starterPrompts: [],
      ...(params.startPage === undefined
        ? {}
        : { startPage: params.startPage }),
      ...(mcpServerRefs.size > 0
        ? { mcpServerRefs: Array.from(mcpServerRefs.values()) }
        : {}),
    },
    omitted: {
      mcpServers: deviceMcpServers,
      unresolvedRefs: Array.from(unresolved),
    },
  };
}
