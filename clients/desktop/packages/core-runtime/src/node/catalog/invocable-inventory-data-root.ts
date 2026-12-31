import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type {
  CatalogInvocableInventoryResolveParams,
  CatalogInvocableInventoryResolveResult,
  InvocableInventoryClaudeProjectScope,
  InvocableInventoryEntry,
} from '@canopy/protocol/canopy-core';
import {
  canonicalInstalledItemRef,
  installedItemKey,
  parseInstalledItemKey,
  type InstalledItemRef,
} from '@canopy/protocol/installed-items';
import type {
  MarketplaceInfo,
  PluginCommandInfo,
  PluginInfo,
  PluginProviderFacet,
  PluginSkillInfo,
} from '@canopy/protocol/plugins';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  BUILT_IN_SKILL_SOURCE_ID,
  CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/skills';
import type { RuntimeModule } from '../../kernel/runtime-profile-graph';
import { isPathInside } from '../path-safety';
import {
  createCoreInvocableInventoryRuntime,
  InvocableInventoryRefusalError,
  type CoreInvocableInventoryHost,
  type InvocableInventoryDisabledPolicy,
} from './invocable-inventory-handlers';
import {
  assignCursorInvocationIds,
  buildPluginMemberCodexNames,
  canonicalPathInside,
  claudeMarketplaceNames,
  createGeneratedSkillName,
  cursorInvocationKey,
  cursorLoadsPluginMemberKind,
  discoverInheritedCursorCapabilities,
  discoverPluginCommandSources,
  discoverPluginMarkdownMembers,
  discoverPluginSkills,
  emptyInheritedCursorCapabilities,
  getSkillSourceDirectoryName,
  inheritedCursorRootLabel,
  normalizePluginSelections,
  parseClaudeJsonFile,
  parseFrontmatterAndBody,
  readClaudeDisabledInstalledPlugins,
  sortCursorPluginMembers,
  type ClaudeSkillSource,
  type CursorInvocationSource,
  type InheritedCursorCapabilities,
  type InheritedCursorRoots,
  type PluginManifest,
} from './invocable-inventory-helpers';
import {
  createInvocableInventoryStore,
  fitInvocableInventoryCache,
  INVOCABLE_INVENTORY_CACHE_VERSION,
  type InvocableInventoryCacheRecord,
} from './invocable-inventory-store';

/*
 * CAN-9911: `core-daemon` is the single writer of
 * `<data>/invocable-inventory-cache.json` (`invocable_inventory_cache`) and
 * serves `core.catalog.invocableInventory.{load,refresh,resolve}`.
 */

/** The generated Codex capability root standalone selected skills load under. */
export const BUILTIN_APP_PLUGIN_NAME = 'builtin-app-plugin';
const LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME = 'canopy-chat-plugins';
const SAFE_COLLECTION_ID = /^[a-f0-9-]+$/;

export interface DataRootInvocableInventoryOptions {
  readonly dataRoot: string;
  readonly brandId?: string;
  readonly brandDisplayName?: string;
  readonly bundledSkillsDir?: string;
  readonly resolveBundledSkillsDir?: () => string | undefined;
  readonly resolveCodexHome?: (
    env: Readonly<Record<string, string | undefined>>,
    os: NodeJS.Platform,
  ) => string | undefined;
  readonly flushDirectory?: (dirPath: string) => Promise<void>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Host OS, supplied by the composing process (platform boundary). */
  readonly os: NodeJS.Platform;
  /** `chatList` (CAN-9911); read per call, so the composer may attach it later. */
  readonly listForChat?: () => CoreInvocableInventoryHost['listForChat'];
  readonly resolveForChat?: () => CoreInvocableInventoryHost['resolveForChat'];
  readonly now?: () => number;
  readonly logWarn?: (message: string, error: unknown) => void;
}

interface LocalSkillRecord {
  readonly name: string;
  readonly sourceId: string;
  readonly description: string;
  readonly source: string;
  readonly userInvocable: boolean;
}

interface CursorPluginSource {
  readonly source: CursorInvocationSource;
  readonly kind: 'plugin_skill' | 'plugin_command';
  readonly name: string;
  readonly description: string;
  readonly sourceDir?: string;
  readonly invocable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function entryId(parts: readonly string[]): string {
  return parts.map((part) => encodeURIComponent(part)).join(':');
}

function isBuiltinSourceId(sourceId: string, brandId?: string): boolean {
  if (
    sourceId === BUILT_IN_SKILL_SOURCE_ID ||
    sourceId === 'builtin' ||
    sourceId === 'builtin/app' ||
    sourceId === 'builtin:canopy' ||
    sourceId === 'builtin/canopy' ||
    sourceId === 'builtin:unstoppable-code' ||
    sourceId === 'builtin/unstoppable-code'
  ) {
    return true;
  }
  if (brandId) {
    return (
      sourceId === `builtin:${brandId}` || sourceId === `builtin/${brandId}`
    );
  }
  return false;
}

function parseSkillLockKey(key: string): {
  sourceId: string;
  skillName: string;
} {
  const slashIndex = key.lastIndexOf('/');
  if (slashIndex === -1) {
    return { sourceId: BUILT_IN_SKILL_SOURCE_ID, skillName: key };
  }
  return {
    sourceId: key.slice(0, slashIndex),
    skillName: key.slice(slashIndex + 1),
  };
}

function isLegacyCodexChatMarketplace(marketplace: {
  id?: unknown;
  name?: unknown;
  sourceUrl?: unknown;
  providerStatus?: unknown;
}): boolean {
  const codexName =
    isRecord(marketplace.providerStatus) &&
    isRecord(marketplace.providerStatus.codex)
      ? marketplace.providerStatus.codex.marketplaceName
      : undefined;
  return (
    marketplace.id === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.name === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.sourceUrl === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    codexName === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME
  );
}

function readCursorUserHomeOverride(
  env: Readonly<Record<string, string | undefined>>,
  brandId: string | undefined,
): string | undefined {
  const brandPrefix = brandId
    ? `${brandId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_CURSOR_USER_HOME`
    : undefined;
  const candidates = [
    ...(brandPrefix ? [env[brandPrefix]] : []),
    env.CANOPY_CURSOR_USER_HOME,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function resolveHomeFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim();
  return fromEnv || homedir();
}

function resolveInheritedRoots(
  env: Readonly<Record<string, string | undefined>>,
  os: NodeJS.Platform,
  brandId: string | undefined,
  resolveCodexHome?: (
    env: Readonly<Record<string, string | undefined>>,
    os: NodeJS.Platform,
  ) => string | undefined,
): InheritedCursorRoots {
  const baseHome = resolveHomeFromEnv(env);
  const userHome = readCursorUserHomeOverride(env, brandId) ?? baseHome;
  const claudeConfigDir =
    env.CLAUDE_CONFIG_DIR?.trim() || path.join(baseHome, '.claude');
  const codexHome =
    resolveCodexHome?.(env, os) ??
    env.CODEX_HOME?.trim() ??
    path.join(baseHome, '.codex');
  return { userHome, claudeConfigDir, codexHome };
}

function hashCanonicalPath(target: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(target);
  } catch {
    resolved = path.resolve(target);
  }
  return createHash('sha256').update(resolved).digest('hex');
}

function isPluginInstallRoot(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function readJsonSyncSafe(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readClaudeJsonSyncSafe(filePath: string): unknown {
  try {
    return parseClaudeJsonFile(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

function readPreferencesRecord(
  dataRoot: string,
): Promise<Record<string, unknown>> {
  return readFile(path.join(dataRoot, 'preferences.json'), 'utf8')
    .then((raw) => {
      const parsed: unknown = JSON.parse(raw);
      return readPreferencesEnvelopeRecord(parsed) ?? {};
    })
    .catch(() => ({}));
}

interface DaemonPluginsCacheReadResult {
  readonly available: boolean;
  readonly marketplaces: MarketplaceInfo[];
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function isPluginSkillInfo(value: unknown): value is PluginSkillInfo {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.path === 'string'
  );
}

function isPluginCommandInfo(value: unknown): value is PluginCommandInfo {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.filePath === 'string'
  );
}

function normalizeFacet(value: unknown): PluginProviderFacet | undefined {
  if (!isRecord(value)) return undefined;
  if (
    (value.provider !== 'claude' && value.provider !== 'codex') ||
    typeof value.name !== 'string'
  ) {
    return undefined;
  }
  const rawDetails = isRecord(value.details) ? value.details : undefined;
  const details = rawDetails
    ? {
        skills: Array.isArray(rawDetails.skills)
          ? rawDetails.skills.filter(isPluginSkillInfo)
          : [],
        commands: Array.isArray(rawDetails.commands)
          ? rawDetails.commands.filter(isPluginCommandInfo)
          : [],
        agents: Array.isArray(rawDetails.agents)
          ? rawDetails.agents.filter(
              (
                item,
              ): item is {
                name: string;
                description: string;
                filePath: string;
              } =>
                isRecord(item) &&
                typeof item.name === 'string' &&
                typeof item.description === 'string' &&
                typeof item.filePath === 'string',
            )
          : [],
        hooks: [],
        mcpServers: [],
        lspServers: [],
        hasReadme: rawDetails.hasReadme === true,
      }
    : undefined;
  return {
    provider: value.provider,
    mode: value.mode === 'compat' ? 'compat' : 'native',
    name: value.name,
    description: typeof value.description === 'string' ? value.description : '',
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
    ...(typeof value.category === 'string' ? { category: value.category } : {}),
    sourcePath: typeof value.sourcePath === 'string' ? value.sourcePath : '',
    installLocation:
      typeof value.installLocation === 'string' ? value.installLocation : '',
    ...(typeof value.cachePath === 'string'
      ? { cachePath: value.cachePath }
      : {}),
    ...(typeof value.cachedAt === 'string' ? { cachedAt: value.cachedAt } : {}),
    ...(details ? { details } : {}),
  };
}

function normalizePluginInfo(
  value: unknown,
  marketplaceId: string,
): PluginInfo | null {
  if (!isRecord(value) || typeof value.name !== 'string') return null;
  const rawSupport = isRecord(value.providerSupport)
    ? value.providerSupport
    : {};
  const claudeSupport = rawSupport.claude === 'native' ? 'native' : 'none';
  const codexSupport =
    rawSupport.codex === 'native' || rawSupport.codex === 'compat'
      ? rawSupport.codex
      : 'none';
  const rawFacets = isRecord(value.facets) ? value.facets : {};
  const claudeFacet = normalizeFacet(rawFacets.claude);
  const codexFacet = normalizeFacet(rawFacets.codex);
  const codexCompatFacet = normalizeFacet(rawFacets.codexCompatibility);
  return {
    name: value.name,
    description: typeof value.description === 'string' ? value.description : '',
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
    ...(typeof value.category === 'string' ? { category: value.category } : {}),
    marketplaceId:
      typeof value.marketplaceId === 'string'
        ? value.marketplaceId
        : marketplaceId,
    sourcePath: typeof value.sourcePath === 'string' ? value.sourcePath : '',
    ...(typeof value.cachePath === 'string'
      ? { cachePath: value.cachePath }
      : {}),
    ...(value.builtIn === true ? { builtIn: true } : {}),
    ...(value.curated === true ? { curated: true } : {}),
    ...(value.codexCompatDisabled === true
      ? { codexCompatDisabled: true }
      : {}),
    providerSupport: {
      claude: claudeSupport,
      codex: codexSupport,
    },
    facets: {
      ...(claudeFacet ? { claude: claudeFacet } : {}),
      ...(codexFacet ? { codex: codexFacet } : {}),
      ...(codexCompatFacet ? { codexCompatibility: codexCompatFacet } : {}),
    },
  };
}

function normalizeMarketplace(value: unknown): MarketplaceInfo | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  if (isLegacyCodexChatMarketplace(value)) return null;
  const marketplaceId = value.id;
  const pluginsRaw = Array.isArray(value.plugins) ? value.plugins : [];
  const plugins = pluginsRaw.flatMap((item) => {
    const plugin = normalizePluginInfo(item, marketplaceId);
    return plugin ? [plugin] : [];
  });
  const rawProviderStatus = isRecord(value.providerStatus)
    ? value.providerStatus
    : {};
  const rawClaude = isRecord(rawProviderStatus.claude)
    ? rawProviderStatus.claude
    : {};
  const rawCodex = isRecord(rawProviderStatus.codex)
    ? rawProviderStatus.codex
    : {};
  const claudeState = rawClaude.state === 'valid' ? 'valid' : 'invalid';
  const codexState = rawCodex.state === 'valid' ? 'valid' : 'invalid';
  const validProviders: Array<'claude' | 'codex'> = [];
  if (claudeState === 'valid') validProviders.push('claude');
  if (codexState === 'valid') validProviders.push('codex');
  return {
    id: value.id,
    name: typeof value.name === 'string' ? value.name : value.id,
    sourceUrl: typeof value.sourceUrl === 'string' ? value.sourceUrl : '',
    sourceType:
      typeof value.sourceType === 'string' ? value.sourceType : 'directory',
    installLocation:
      typeof value.installLocation === 'string' ? value.installLocation : '',
    ...(typeof value.lastUpdated === 'string'
      ? { lastUpdated: value.lastUpdated }
      : {}),
    pluginCount: plugins.length,
    plugins,
    providerStatus: {
      claude: {
        provider: 'claude',
        state: claudeState,
        accepted: rawClaude.accepted === true,
        pluginCount:
          typeof rawClaude.pluginCount === 'number' ? rawClaude.pluginCount : 0,
        lastCheckedAt:
          typeof rawClaude.lastCheckedAt === 'string'
            ? rawClaude.lastCheckedAt
            : '',
        ...(typeof rawClaude.marketplaceName === 'string'
          ? { marketplaceName: rawClaude.marketplaceName }
          : {}),
        ...(typeof rawClaude.installLocation === 'string'
          ? { installLocation: rawClaude.installLocation }
          : {}),
      },
      codex: {
        provider: 'codex',
        state: codexState,
        accepted: rawCodex.accepted === true,
        pluginCount:
          typeof rawCodex.pluginCount === 'number' ? rawCodex.pluginCount : 0,
        lastCheckedAt:
          typeof rawCodex.lastCheckedAt === 'string'
            ? rawCodex.lastCheckedAt
            : '',
        ...(typeof rawCodex.marketplaceName === 'string'
          ? { marketplaceName: rawCodex.marketplaceName }
          : {}),
        ...(typeof rawCodex.marketplacePath === 'string'
          ? { marketplacePath: rawCodex.marketplacePath }
          : {}),
        ...(typeof rawCodex.installLocation === 'string'
          ? { installLocation: rawCodex.installLocation }
          : {}),
      },
    },
    validProviders,
  };
}

async function readPluginsCacheWithOverlay(
  dataRoot: string,
): Promise<DaemonPluginsCacheReadResult> {
  let rawBytes: string;
  try {
    rawBytes = await readFile(
      path.join(dataRoot, 'plugins-cache.json'),
      'utf8',
    );
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) {
      return { available: true, marketplaces: [] };
    }
    return { available: false, marketplaces: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes);
  } catch {
    return { available: false, marketplaces: [] };
  }
  if (!isRecord(parsed) || parsed.version !== 2) {
    return { available: false, marketplaces: [] };
  }
  const prefs = await readPreferencesRecord(dataRoot);
  const disabledSet = new Set(
    stringList(prefs.codexCompatDisabledPlugins).map((entry) =>
      entry.toLowerCase(),
    ),
  );
  const marketplacesRaw = Array.isArray(parsed.marketplaces)
    ? parsed.marketplaces
    : [];
  const marketplaces: MarketplaceInfo[] = [];
  for (const item of marketplacesRaw) {
    const normalized = normalizeMarketplace(item);
    if (!normalized) continue;
    if (disabledSet.size > 0) {
      for (const plugin of normalized.plugins) {
        const key = `${normalized.id.toLowerCase()}/${plugin.name.toLowerCase()}`;
        if (disabledSet.has(key)) {
          plugin.codexCompatDisabled = true;
        }
      }
    }
    marketplaces.push(normalized);
  }
  return { available: true, marketplaces };
}

const MAX_SKILL_MD_BYTES = 128 * 1024;

function readSkillMeta(
  rootDir: string,
  skillDir: string,
): {
  description: string;
  userInvocable: boolean;
} | null {
  const realSkillDir = canonicalPathInside(rootDir, skillDir);
  if (!realSkillDir) return null;
  const skillMd = path.join(realSkillDir, 'SKILL.md');
  const realSkillMd = canonicalPathInside(realSkillDir, skillMd);
  if (!realSkillMd) return null;
  try {
    const info = fs.lstatSync(realSkillMd);
    if (!info.isFile() || info.size > MAX_SKILL_MD_BYTES) return null;
    const raw = fs.readFileSync(realSkillMd, 'utf8');
    const { frontmatter } = parseFrontmatterAndBody(raw);
    return {
      description:
        typeof frontmatter.description === 'string'
          ? frontmatter.description.trim()
          : '',
      userInvocable: frontmatter['user-invocable'] !== false,
    };
  } catch {
    return null;
  }
}

async function scanDirectorySkills(
  containmentRoot: string,
  dir: string,
  sourceId: string,
  sourceLabel: string,
): Promise<LocalSkillRecord[]> {
  const canonicalDir = canonicalPathInside(containmentRoot, dir);
  if (!canonicalDir) return [];
  let entries;
  try {
    entries = await readdir(canonicalDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: LocalSkillRecord[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const skillDir = path.join(canonicalDir, entry.name);
    if (!isPathInside(canonicalDir, skillDir)) continue;
    const meta = readSkillMeta(containmentRoot, skillDir);
    if (!meta) continue;
    results.push({
      name: entry.name,
      sourceId,
      description: meta.description,
      source: sourceLabel,
      userInvocable: meta.userInvocable,
    });
  }
  return results;
}

async function readLocalSkills(
  dataRoot: string,
  bundledSkillsDir: string | undefined,
  brandDisplayName: string,
  os: NodeJS.Platform,
): Promise<LocalSkillRecord[]> {
  const skillsRoot = path.join(dataRoot, 'skills');
  const results: LocalSkillRecord[] = [];
  try {
    const raw = await readFile(
      path.join(skillsRoot, 'skills-lock.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && parsed.version === 2 && isRecord(parsed.skills)) {
      for (const [key, entry] of Object.entries(parsed.skills)) {
        if (!isRecord(entry)) continue;
        const { sourceId, skillName } = parseSkillLockKey(key);
        const dirSegment = getSkillSourceDirectoryName(sourceId, os);
        if (
          !dirSegment ||
          !skillName ||
          skillName === '.' ||
          skillName === '..' ||
          skillName.includes('/') ||
          skillName.includes('\\') ||
          skillName.includes('\0')
        ) {
          continue;
        }
        const skillDir = path.join(skillsRoot, dirSegment, skillName);
        const canonicalDir = canonicalPathInside(skillsRoot, skillDir);
        if (!canonicalDir) {
          continue;
        }
        const meta = readSkillMeta(skillsRoot, canonicalDir);
        if (!meta) continue;
        const rawSource =
          typeof entry.source === 'string' && entry.source.trim().length > 0
            ? entry.source.trim()
            : sourceId;
        results.push({
          name: skillName,
          sourceId,
          description: meta.description,
          source: rawSource,
          userInvocable: meta.userInvocable,
        });
      }
    }
  } catch {
    // Missing or unreadable lock file yields no lock-backed skills.
  }

  if (bundledSkillsDir) {
    results.push(
      ...(await scanDirectorySkills(
        bundledSkillsDir,
        bundledSkillsDir,
        BUILT_IN_SKILL_SOURCE_ID,
        `${brandDisplayName} (built-in)`,
      )),
    );
  }

  const customDirSegment = getSkillSourceDirectoryName(
    CUSTOM_SKILL_SOURCE_ID,
    os,
  );
  if (customDirSegment) {
    results.push(
      ...(await scanDirectorySkills(
        skillsRoot,
        path.join(skillsRoot, customDirSegment),
        CUSTOM_SKILL_SOURCE_ID,
        `${brandDisplayName} (custom)`,
      )),
    );
  }

  results.sort((left, right) => left.name.localeCompare(right.name));
  return results;
}

/**
 * A selected skill's folder: the bundled skills for a built-in source, else
 * `<data>/skills/<source folder>/<skill>` under the platform's source folder
 * name (`getSkillSourceDirectoryName`), canonical and contained.
 */
export function resolveSkillDirForRef(
  dataRoot: string,
  bundledSkillsDir: string | undefined,
  os: NodeJS.Platform,
  ref: { sourceId: string; skillName: string },
  brandId?: string,
): { root: string; dir: string } | null {
  if (
    !ref.skillName ||
    ref.skillName === '.' ||
    ref.skillName === '..' ||
    ref.skillName.includes('/') ||
    ref.skillName.includes('\\') ||
    ref.skillName.includes('\0')
  ) {
    return null;
  }
  if (isBuiltinSourceId(ref.sourceId, brandId)) {
    if (!bundledSkillsDir) return null;
    const dir = path.join(bundledSkillsDir, ref.skillName);
    const canonicalDir = canonicalPathInside(bundledSkillsDir, dir);
    if (!canonicalDir) return null;
    return { root: bundledSkillsDir, dir: canonicalDir };
  }
  const skillsRoot = path.join(dataRoot, 'skills');
  const segment = getSkillSourceDirectoryName(ref.sourceId, os);
  if (!segment) return null;
  const dir = path.join(skillsRoot, segment, ref.skillName);
  const canonicalDir = canonicalPathInside(skillsRoot, dir);
  if (!canonicalDir) return null;
  return { root: skillsRoot, dir: canonicalDir };
}

function cursorSkillSourceDir(
  dataRoot: string,
  bundledSkillsDir: string | undefined,
  os: NodeJS.Platform,
  ref: { sourceId: string; skillName: string },
  brandId?: string,
): string | null {
  const located = resolveSkillDirForRef(
    dataRoot,
    bundledSkillsDir,
    os,
    ref,
    brandId,
  );
  if (!located) return null;
  if (readSkillMeta(located.root, located.dir) === null) return null;
  const canonical = canonicalPathInside(located.root, located.dir);
  if (!canonical || canonical === realpathOrNull(located.root)) {
    return null;
  }
  return canonical;
}

function deduplicateName(name: string, used: Map<string, number>): string {
  const count = used.get(name) ?? 0;
  used.set(name, count + 1);
  return count === 0 ? name : `${name}-${count}`;
}

/**
 * Each selected standalone skill's generated name in Codex's aggregate
 * capability root (sanitized, collisions numbered), keyed `source/skill`.
 */
export function codexAggregateSkillInvocationNamesForRefs(
  dataRoot: string,
  bundledSkillsDir: string | undefined,
  os: NodeJS.Platform,
  skillRefs: readonly { sourceId: string; skillName: string }[],
  brandId?: string,
): Map<string, string> {
  const explicitSkills: Array<{ key: string; name: string }> = [];
  const usedSkillNames = new Map<string, number>();
  for (const ref of skillRefs) {
    const located = resolveSkillDirForRef(
      dataRoot,
      bundledSkillsDir,
      os,
      ref,
      brandId,
    );
    if (!located) continue;
    if (readSkillMeta(located.root, located.dir) === null) continue;
    explicitSkills.push({
      key: `${ref.sourceId}/${ref.skillName}`,
      name: deduplicateName(ref.skillName, usedSkillNames),
    });
  }
  const usedGeneratedNames = new Set<string>();
  const result = new Map<string, string>();
  for (const skill of explicitSkills) {
    result.set(
      skill.key,
      createGeneratedSkillName(skill.name, usedGeneratedNames),
    );
  }
  return result;
}

const MAX_PLUGIN_MANIFEST_BYTES = 512 * 1024;

function readPluginManifestSync(
  pluginPath: string,
  provider: 'claude' | 'codex',
): PluginManifest | null {
  const toStringOrList = (value: unknown): string | string[] | undefined => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.filter((item): item is string => typeof item === 'string');
    }
    return undefined;
  };
  const read = (relativePath: string): PluginManifest | null => {
    const candidate = path.join(pluginPath, relativePath);
    const canonical = canonicalPathInside(pluginPath, candidate);
    if (!canonical) return null;
    try {
      const info = fs.lstatSync(canonical);
      if (!info.isFile() || info.size > MAX_PLUGIN_MANIFEST_BYTES) return null;
    } catch {
      return null;
    }
    const parsed = readJsonSyncSafe(canonical);
    if (!isRecord(parsed)) return null;
    const skills = toStringOrList(parsed.skills);
    const commands = toStringOrList(parsed.commands);
    const agents = toStringOrList(parsed.agents);
    return {
      name: typeof parsed.name === 'string' ? parsed.name : '',
      ...(typeof parsed.description === 'string'
        ? { description: parsed.description }
        : {}),
      ...(typeof parsed.version === 'string'
        ? { version: parsed.version }
        : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(commands !== undefined ? { commands } : {}),
      ...(agents !== undefined ? { agents } : {}),
    };
  };
  if (provider === 'codex') return read('.codex-plugin/plugin.json');
  return (
    read('.claude-plugin/plugin.json') ?? read('.codex-plugin/plugin.json')
  );
}

function buildProjectionPlanFromFacet(
  plugin: PluginInfo,
  claudeFacet: PluginProviderFacet,
): { generatedCommandNames: ReadonlyMap<string, string> } | null {
  const pluginPath = claudeFacet.cachePath || claudeFacet.installLocation;
  const details = claudeFacet.details;

  let skills: Array<{
    name: string;
    description: string;
    path: string;
    userInvocable?: boolean;
  }>;
  let commands: Array<{ name: string; description: string; filePath: string }>;
  let agents: Array<{ name: string; description: string; filePath: string }>;

  if (!details && pluginPath && fs.existsSync(pluginPath)) {
    const manifest = readPluginManifestSync(pluginPath, 'claude');
    const diskSkills: ClaudeSkillSource[] = discoverPluginSkills(
      pluginPath,
      manifest,
    );
    const diskCommands = discoverPluginMarkdownMembers(
      pluginPath,
      manifest,
      'commands',
    );
    const diskAgents = discoverPluginMarkdownMembers(
      pluginPath,
      manifest,
      'agents',
    );
    skills = diskSkills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      path: skill.skillMdPath,
      ...(typeof skill.metadata['user-invocable'] === 'boolean'
        ? { userInvocable: skill.metadata['user-invocable'] }
        : {}),
    }));
    commands = diskCommands;
    agents = diskAgents;
  } else if (details) {
    skills = details.skills
      .map((skill) => ({
        name: skill.name.trim(),
        description: skill.description.trim(),
        path: skill.path,
        ...(typeof skill.userInvocable === 'boolean'
          ? { userInvocable: skill.userInvocable }
          : {}),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
    commands = details.commands
      .map((command) => ({
        name: command.name.trim(),
        description: command.description.trim(),
        filePath: command.filePath,
      }))
      .sort((left, right) => left.filePath.localeCompare(right.filePath));
    agents = details.agents
      .map((agent) => ({
        name: agent.name.trim(),
        description: agent.description.trim(),
        filePath: agent.filePath,
      }))
      .sort((left, right) => left.filePath.localeCompare(right.filePath));
  } else {
    return null;
  }

  const codexNames = buildPluginMemberCodexNames({
    skills,
    commands,
    agents,
  });
  return { generatedCommandNames: codexNames.commandNames };
}

function facetPluginName(
  plugin: PluginInfo,
  facet: PluginProviderFacet | undefined,
): string {
  return facet?.name || plugin.name;
}

function facetRoot(facet: PluginProviderFacet): string | null {
  const installedRoot = facet.cachePath || facet.installLocation;
  if (installedRoot) return path.resolve(installedRoot);
  return facet.sourcePath && path.isAbsolute(facet.sourcePath)
    ? path.resolve(facet.sourcePath)
    : null;
}

function pluginSkillInvocable(skill: PluginSkillInfo): boolean {
  return skill.userInvocable !== false;
}

function marketplacePlugin(
  marketplaces: readonly MarketplaceInfo[],
  marketplaceId: string,
  pluginName: string,
): PluginInfo | null {
  const marketplace = marketplaces.find((entry) => entry.id === marketplaceId);
  return (
    marketplace?.plugins.find(
      (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
    ) ?? null
  );
}

function findSkill(
  facet: PluginProviderFacet | undefined,
  name: string,
): PluginSkillInfo | null {
  return facet?.details?.skills.find((skill) => skill.name === name) ?? null;
}

function findCommand(
  facet: PluginProviderFacet | undefined,
  name: string,
): PluginCommandInfo | null {
  return (
    facet?.details?.commands.find((command) => command.name === name) ?? null
  );
}

function cursorMemberFacet(plugin: PluginInfo): {
  facet: PluginProviderFacet;
  commands: boolean;
} | null {
  if (plugin.providerSupport.claude === 'native' && plugin.facets.claude) {
    return { facet: plugin.facets.claude, commands: true };
  }
  if (plugin.providerSupport.codex === 'native' && plugin.facets.codex) {
    return { facet: plugin.facets.codex, commands: false };
  }
  return null;
}

function cursorPluginSources(plugin: PluginInfo): CursorPluginSource[] {
  const member = cursorMemberFacet(plugin);
  const details = member?.facet.details;
  if (!member || !details) return [];
  const sources: CursorPluginSource[] = [];
  for (const skill of details.skills) {
    sources.push({
      source: {
        kind: 'plugin_skill',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
        memberName: skill.name,
      },
      kind: 'plugin_skill',
      name: skill.name,
      description: skill.description,
      invocable: pluginSkillInvocable(skill),
    });
  }
  if (member.commands) {
    for (const command of details.commands) {
      sources.push({
        source: {
          kind: 'plugin_command',
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.name,
          memberName: command.name,
        },
        kind: 'plugin_command',
        name: command.name,
        description: command.description,
        invocable: true,
      });
    }
  }
  return sortCursorPluginMembers(sources);
}

function cursorPluginSourcesAt(
  root: string,
  provider: 'claude' | 'codex',
  marketplaceId: string,
  pluginName: string,
): CursorPluginSource[] {
  const manifest = readPluginManifestSync(root, provider);
  const members: CursorPluginSource[] = discoverPluginSkills(
    root,
    manifest,
  ).map((skill) => ({
    source: {
      kind: 'plugin_skill',
      marketplaceId,
      pluginName,
      memberName: skill.name,
    },
    kind: 'plugin_skill',
    name: skill.name,
    description: skill.description,
    invocable: skill.metadata['user-invocable'] !== false,
    sourceDir: skill.sourceDir,
  }));
  if (cursorLoadsPluginMemberKind(provider, 'commands')) {
    for (const command of discoverPluginCommandSources(root, manifest)) {
      members.push({
        source: {
          kind: 'plugin_command',
          marketplaceId,
          pluginName,
          memberName: command.name,
        },
        kind: 'plugin_command',
        name: command.name,
        description: command.description,
        invocable: true,
      });
    }
  }
  return sortCursorPluginMembers(members);
}

function cursorPluginDiskSources(
  plugin: PluginInfo,
): CursorPluginSource[] | null {
  const member = cursorMemberFacet(plugin);
  if (!member) return null;
  const root = facetRoot(member.facet);
  if (!root) return null;
  return cursorPluginSourcesAt(
    root,
    member.facet.provider,
    plugin.marketplaceId,
    plugin.name,
  );
}

function addClaudeLikePluginEntries(
  entries: InvocableInventoryEntry[],
  provider: 'claude' | 'ollama',
  plugin: PluginInfo,
): void {
  if (plugin.providerSupport.claude !== 'native') return;
  const facet = plugin.facets.claude;
  if (!facet?.details) return;

  for (const skill of facet.details.skills) {
    if (!pluginSkillInvocable(skill)) continue;
    const displayName = `/${plugin.name}:${skill.name}`;
    entries.push({
      id: entryId([
        provider,
        'plugin_skill',
        plugin.marketplaceId,
        plugin.name,
        skill.name,
      ]),
      provider,
      kind: 'plugin_skill',
      name: skill.name,
      displayName,
      description: skill.description,
      insertText: `${displayName} `,
      invocationKey: displayName,
      enableRef: {
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      },
      sourceLabel: plugin.name,
    });
  }

  for (const command of facet.details.commands) {
    const displayName = `/${command.name}`;
    entries.push({
      id: entryId([
        provider,
        'plugin_command',
        plugin.marketplaceId,
        plugin.name,
        command.name,
      ]),
      provider,
      kind: 'plugin_command',
      name: command.name,
      displayName,
      description: command.description,
      insertText: `${displayName} `,
      invocationKey: displayName,
      enableRef: {
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      },
      sourceLabel: plugin.name,
    });
  }
}

function addCodexPluginEntries(
  entries: InvocableInventoryEntry[],
  plugin: PluginInfo,
): void {
  if (plugin.providerSupport.codex === 'none') return;

  const nativeFacet = plugin.facets.codex;
  if (nativeFacet?.details) {
    const pluginName = facetPluginName(plugin, nativeFacet);
    for (const skill of nativeFacet.details.skills) {
      const displayName = `$${pluginName}:${skill.name}`;
      entries.push({
        id: entryId([
          'codex',
          'plugin_skill',
          plugin.marketplaceId,
          plugin.name,
          skill.name,
        ]),
        provider: 'codex',
        kind: 'plugin_skill',
        name: skill.name,
        displayName,
        description: skill.description,
        insertText: `${displayName} `,
        invocationKey: displayName,
        enableRef: {
          kind: 'plugin',
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.name,
        },
        sourceLabel: plugin.name,
      });
    }
    return;
  }

  if (plugin.codexCompatDisabled === true) return;
  const claudeFacet = plugin.facets.claude;
  if (!claudeFacet?.details) return;
  const projectionPlan = buildProjectionPlanFromFacet(plugin, claudeFacet);
  if (!projectionPlan) return;
  const compatFacet = plugin.facets.codexCompatibility;
  const pluginName = facetPluginName(plugin, compatFacet ?? claudeFacet);
  const requiresCodexCompatPrepare = !compatFacet;

  for (const skill of claudeFacet.details.skills) {
    const displayName = `$${pluginName}:${skill.name}`;
    entries.push({
      id: entryId([
        'codex',
        'plugin_skill',
        plugin.marketplaceId,
        plugin.name,
        skill.name,
      ]),
      provider: 'codex',
      kind: 'plugin_skill',
      name: skill.name,
      displayName,
      description: skill.description,
      insertText: `${displayName} `,
      invocationKey: displayName,
      enableRef: {
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      },
      ...(requiresCodexCompatPrepare ? { requiresCodexCompatPrepare } : {}),
      sourceLabel: plugin.name,
    });
  }

  for (const command of claudeFacet.details.commands) {
    const generatedName =
      projectionPlan.generatedCommandNames.get(command.name) ?? command.name;
    const displayName = `$${pluginName}:${generatedName}`;
    entries.push({
      id: entryId([
        'codex',
        'plugin_command',
        plugin.marketplaceId,
        plugin.name,
        command.name,
        generatedName,
      ]),
      provider: 'codex',
      kind: 'plugin_command',
      name: generatedName,
      sourceName: command.name,
      displayName,
      description: command.description,
      insertText: `${displayName} `,
      invocationKey: displayName,
      enableRef: {
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      },
      ...(requiresCodexCompatPrepare ? { requiresCodexCompatPrepare } : {}),
      sourceLabel: plugin.name,
    });
  }
}

function addCursorPluginEntries(
  entries: InvocableInventoryEntry[],
  plugin: PluginInfo,
): void {
  const sources = cursorPluginSources(plugin);
  const ids = assignCursorInvocationIds(sources.map((item) => item.source));
  for (const item of sources) {
    if (!item.invocable) continue;
    const id = ids.get(cursorInvocationKey(item.source));
    if (!id) continue;
    const invocationKey = `/${id}`;
    entries.push({
      id: entryId([
        'cursor',
        item.kind,
        plugin.marketplaceId,
        plugin.name,
        item.name,
      ]),
      provider: 'cursor',
      kind: item.kind,
      name: item.name,
      displayName: invocationKey,
      description: item.description,
      insertText: `${invocationKey} `,
      invocationKey,
      enableRef: {
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      },
      sourceLabel: plugin.name,
    });
  }
}

function inheritedSkillSource(skill: {
  origin: InheritedCursorCapabilities['skills'][number]['origin'];
  plugin?: string;
  name: string;
}): Extract<CursorInvocationSource, { kind: 'inherited_skill' }> {
  return skill.plugin === undefined
    ? { kind: 'inherited_skill', origin: skill.origin, name: skill.name }
    : {
        kind: 'inherited_skill',
        origin: skill.origin,
        name: skill.name,
        plugin: skill.plugin,
      };
}

function inheritedCommandSource(command: {
  origin: InheritedCursorCapabilities['commands'][number]['origin'];
  plugin?: string;
  name: string;
}): Extract<CursorInvocationSource, { kind: 'inherited_command' }> {
  return command.plugin === undefined
    ? { kind: 'inherited_command', origin: command.origin, name: command.name }
    : {
        kind: 'inherited_command',
        origin: command.origin,
        name: command.name,
        plugin: command.plugin,
      };
}

function inheritedSources(
  inherited: InheritedCursorCapabilities,
  excludeDirs?: { has(dir: string): boolean },
): CursorInvocationSource[] {
  return [
    ...inherited.skills
      .filter((skill) => !excludeDirs?.has(skill.sourceDir))
      .map((skill) => inheritedSkillSource(skill)),
    ...inherited.commands.map((command) => inheritedCommandSource(command)),
  ];
}

function addInheritedCursorEntries(
  entries: InvocableInventoryEntry[],
  inherited: InheritedCursorCapabilities,
): void {
  const ids = assignCursorInvocationIds(inheritedSources(inherited));
  for (const skill of inherited.skills) {
    if (!skill.userInvocable) continue;
    const source = inheritedSkillSource(skill);
    const id = ids.get(cursorInvocationKey(source));
    if (!id) continue;
    const invocationKey = `/${id}`;
    entries.push({
      id: entryId([
        'cursor',
        'inherited_skill',
        skill.origin,
        ...(skill.plugin === undefined ? [] : [skill.plugin]),
        skill.name,
      ]),
      provider: 'cursor',
      kind: 'inherited_skill',
      name: skill.name,
      displayName: invocationKey,
      description: skill.description,
      insertText: `${invocationKey} `,
      invocationKey,
      enableRef: { kind: 'none' },
      sourceLabel: inheritedCursorRootLabel(source),
    });
  }
  for (const command of inherited.commands) {
    const source = inheritedCommandSource(command);
    const id = ids.get(cursorInvocationKey(source));
    if (!id) continue;
    const invocationKey = `/${id}`;
    entries.push({
      id: entryId([
        'cursor',
        'inherited_command',
        command.origin,
        ...(command.plugin === undefined ? [] : [command.plugin]),
        command.name,
      ]),
      provider: 'cursor',
      kind: 'inherited_command',
      name: command.name,
      displayName: invocationKey,
      description: command.description,
      insertText: `${invocationKey} `,
      invocationKey,
      enableRef: { kind: 'none' },
      sourceLabel: inheritedCursorRootLabel(source),
    });
  }
}

function inheritedEntryForRow(
  inherited: InheritedCursorCapabilities,
  entry: InvocableInventoryEntry,
): { source: CursorInvocationSource; sourceDir?: string } | null {
  if (entry.kind === 'inherited_skill') {
    for (const skill of inherited.skills) {
      if (!skill.userInvocable || skill.name !== entry.name) continue;
      const source = inheritedSkillSource(skill);
      if (inheritedCursorRootLabel(source) === entry.sourceLabel) {
        return { source, sourceDir: skill.sourceDir };
      }
    }
    return null;
  }
  if (entry.kind === 'inherited_command') {
    for (const command of inherited.commands) {
      if (command.name !== entry.name) continue;
      const source = inheritedCommandSource(command);
      if (inheritedCursorRootLabel(source) === entry.sourceLabel) {
        return { source };
      }
    }
  }
  return null;
}

function readClaudeEnabledPluginsWithScope(
  claudeConfigDir: string,
  projectScope?: InvocableInventoryClaudeProjectScope,
): Map<string, string> | null {
  const installedFile = path.join(
    claudeConfigDir,
    'plugins',
    'installed_plugins.json',
  );
  try {
    fs.statSync(installedFile);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return new Map();
    return null;
  }
  const parsed = readClaudeJsonSyncSafe(installedFile);
  if (!isRecord(parsed) || !isRecord(parsed.plugins)) return null;
  const userSettingsRaw = readClaudeJsonSyncSafe(
    path.join(claudeConfigDir, 'settings.json'),
  );
  const userSettings =
    isRecord(userSettingsRaw) && isRecord(userSettingsRaw.enabledPlugins)
      ? userSettingsRaw.enabledPlugins
      : {};
  const projectSettings = projectScope?.enabledPlugins ?? {};
  const enabled = new Map<string, string>();
  for (const [key, entry] of Object.entries(parsed.plugins)) {
    const setting = Object.prototype.hasOwnProperty.call(projectSettings, key)
      ? projectSettings[key]
      : userSettings[key];
    if (setting === false) continue;
    const candidates = Array.isArray(entry) ? entry : [entry];
    let best: { rank: number; installPath: string } | undefined;
    for (const candidate of candidates) {
      if (!isRecord(candidate)) continue;
      const installPath =
        typeof candidate.installPath === 'string'
          ? candidate.installPath
          : typeof candidate.path === 'string'
            ? candidate.path
            : typeof candidate.installLocation === 'string'
              ? candidate.installLocation
              : undefined;
      if (installPath === undefined || !isPluginInstallRoot(installPath)) {
        continue;
      }
      const isUserScoped =
        candidate.scope !== 'project' && candidate.scope !== 'local';
      if (!isUserScoped) {
        if (
          projectScope === undefined ||
          typeof candidate.projectPath !== 'string' ||
          hashCanonicalPath(candidate.projectPath) !==
            projectScope.projectPathHash
        ) {
          continue;
        }
      }
      const rank =
        candidate.scope === 'local' ? 2 : candidate.scope === 'project' ? 1 : 0;
      if (best === undefined || rank > best.rank) {
        best = { rank, installPath: path.resolve(installPath) };
      }
    }
    if (best) enabled.set(key, best.installPath);
  }
  return enabled;
}

function inheritedClaudePluginRefs(
  marketplaces: readonly MarketplaceInfo[],
  effective: {
    pluginRefs: readonly { marketplaceId: string; pluginName: string }[];
  },
  tombstones:
    | {
        pluginRefs?: readonly { marketplaceId: string; pluginName: string }[];
      }
    | undefined,
  claudeEnabled: ReadonlyMap<string, string> | null,
  disabledPluginRefs: readonly {
    marketplaceId: string;
    pluginName: string;
  }[],
): Array<{ marketplaceId: string; pluginName: string; installPath: string }> {
  if (!claudeEnabled) return [];
  const refKey = (ref: { marketplaceId: string; pluginName: string }): string =>
    `${ref.marketplaceId}\u0000${ref.pluginName.toLowerCase()}`;
  const excluded = new Set<string>();
  for (const ref of effective.pluginRefs) excluded.add(refKey(ref));
  for (const ref of tombstones?.pluginRefs ?? []) excluded.add(refKey(ref));
  for (const ref of disabledPluginRefs) excluded.add(refKey(ref));
  const covered = new Set<string>();
  const namesById = new Map<string, readonly string[]>();
  for (const marketplace of marketplaces) {
    if (!namesById.has(marketplace.id)) {
      namesById.set(marketplace.id, claudeMarketplaceNames(marketplace));
    }
  }
  for (const ref of [
    ...effective.pluginRefs,
    ...(tombstones?.pluginRefs ?? []),
    ...disabledPluginRefs,
  ]) {
    for (const name of namesById.get(ref.marketplaceId) ?? [
      ref.marketplaceId,
    ]) {
      for (const key of Array.from(claudeEnabled.keys())) {
        if (
          key.toLowerCase().startsWith(`${ref.pluginName.toLowerCase()}@`) &&
          key.slice(key.lastIndexOf('@') + 1) === name
        ) {
          covered.add(key);
        }
      }
    }
  }
  const refs: Array<{
    marketplaceId: string;
    pluginName: string;
    installPath: string;
  }> = [];
  for (const marketplace of marketplaces) {
    const names =
      namesById.get(marketplace.id) ?? claudeMarketplaceNames(marketplace);
    for (const plugin of marketplace.plugins) {
      let install: { key: string; installPath: string } | undefined;
      for (const name of names) {
        const key = `${plugin.name}@${name}`;
        const installPath = claudeEnabled.get(key);
        if (installPath !== undefined) {
          install = { key, installPath };
          break;
        }
      }
      if (!install || covered.has(install.key)) continue;
      covered.add(install.key);
      const ref = { marketplaceId: marketplace.id, pluginName: plugin.name };
      const key = refKey(ref);
      if (excluded.has(key)) continue;
      excluded.add(key);
      refs.push({ ...ref, installPath: install.installPath });
    }
  }
  return refs;
}

interface DaemonDisabledPolicy extends InvocableInventoryDisabledPolicy {
  readonly disabledPluginRefs: Array<{
    marketplaceId: string;
    pluginName: string;
  }>;
}

async function readDaemonDisabledPolicy(
  dataRoot: string,
  claudeConfigDir: string,
  extraDisabledPluginRefs?: readonly {
    readonly marketplaceId: string;
    readonly pluginName: string;
  }[],
): Promise<DaemonDisabledPolicy> {
  const prefs = await readPreferencesRecord(dataRoot);
  const refs: InstalledItemRef[] = [];
  for (const key of stringList(prefs.disabledInstalledItems)) {
    const ref = parseInstalledItemKey(key);
    if (ref) refs.push(ref);
  }
  if (Array.isArray(prefs.parkedCodexPlugins)) {
    for (const entry of prefs.parkedCodexPlugins) {
      if (isRecord(entry) && typeof entry.key === 'string') {
        const ref = parseInstalledItemKey(entry.key);
        if (ref) refs.push(ref);
      }
    }
  }
  if (Array.isArray(prefs.pendingInstalledItemUninstalls)) {
    for (const pending of prefs.pendingInstalledItemUninstalls) {
      if (!isRecord(pending) || !Array.isArray(pending.refs)) continue;
      for (const candidate of pending.refs) {
        if (!isRecord(candidate) || typeof candidate.kind !== 'string') {
          continue;
        }
        if (
          candidate.kind === 'plugin' &&
          typeof candidate.marketplaceId === 'string' &&
          typeof candidate.pluginName === 'string'
        ) {
          refs.push({
            kind: 'plugin',
            marketplaceId: candidate.marketplaceId,
            pluginName: candidate.pluginName,
          });
        } else if (
          candidate.kind === 'skill' &&
          typeof candidate.sourceId === 'string' &&
          typeof candidate.skillName === 'string'
        ) {
          refs.push({
            kind: 'skill',
            sourceId: candidate.sourceId,
            skillName: candidate.skillName,
          });
        } else if (
          candidate.kind === 'collection' &&
          typeof candidate.collectionId === 'string'
        ) {
          refs.push({
            kind: 'collection',
            collectionId: candidate.collectionId,
          });
        }
      }
    }
  }
  for (const id of readClaudeDisabledInstalledPlugins(claudeConfigDir)) {
    const separator = id.lastIndexOf('@');
    if (separator > 0 && separator < id.length - 1) {
      refs.push({
        kind: 'plugin',
        marketplaceId: id.slice(separator + 1),
        pluginName: id.slice(0, separator).toLowerCase(),
      });
    }
  }
  for (const extra of extraDisabledPluginRefs ?? []) {
    refs.push({
      kind: 'plugin',
      marketplaceId: extra.marketplaceId,
      pluginName: extra.pluginName.toLowerCase(),
    });
  }

  const cache = await readPluginsCacheWithOverlay(dataRoot);
  const canonical = (ref: InstalledItemRef): InstalledItemRef =>
    canonicalInstalledItemRef(ref, cache.marketplaces);
  const disabled = new Set(refs.map((ref) => installedItemKey(canonical(ref))));
  const disabledPluginRefs = refs.flatMap((ref) => {
    const item = canonical(ref);
    return item.kind === 'plugin'
      ? [{ marketplaceId: item.marketplaceId, pluginName: item.pluginName }]
      : [];
  });
  return {
    disabledPluginRefs,
    isDisabled(ref: InstalledItemRef): boolean {
      return (
        (ref.kind === 'plugin' && !cache.available) ||
        disabled.has(installedItemKey(canonical(ref)))
      );
    },
  };
}

async function readCollectionMembers(
  dataRoot: string,
  collectionId: string,
): Promise<{
  skills: Array<{ sourceId: string; skillName: string }>;
  plugins: Array<{ marketplaceId: string; pluginName: string }>;
} | null> {
  if (!SAFE_COLLECTION_ID.test(collectionId)) return null;
  const filePath = path.join(
    dataRoot,
    'collections',
    `collection-${collectionId}.json`,
  );
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed.collection)) return null;
    const collection = parsed.collection;
    const skills = Array.isArray(collection.skills)
      ? collection.skills.flatMap((item) =>
          isRecord(item) &&
          typeof item.sourceId === 'string' &&
          typeof item.skillName === 'string'
            ? [{ sourceId: item.sourceId, skillName: item.skillName }]
            : [],
        )
      : [];
    const plugins = Array.isArray(collection.plugins)
      ? collection.plugins.flatMap((item) =>
          isRecord(item) &&
          typeof item.marketplaceId === 'string' &&
          typeof item.pluginName === 'string'
            ? [
                {
                  marketplaceId: item.marketplaceId,
                  pluginName: item.pluginName,
                },
              ]
            : [],
        )
      : [];
    return { skills, plugins };
  } catch {
    return null;
  }
}

async function resolveEffectiveRefsForInventory(
  dataRoot: string,
  rawSelections: CatalogInvocableInventoryResolveParams['selections'],
  policy: DaemonDisabledPolicy,
  excludedSkillKeys: ReadonlySet<string>,
): Promise<{
  skillRefs: Array<{ sourceId: string; skillName: string }>;
  pluginRefs: Array<{ marketplaceId: string; pluginName: string }>;
}> {
  const selections = normalizePluginSelections(rawSelections);
  const skillRefs = new Map<string, { sourceId: string; skillName: string }>();
  const pluginRefs = new Map<
    string,
    { marketplaceId: string; pluginName: string }
  >();
  for (const { sourceId, skillName } of selections.skillRefs) {
    const ref = { sourceId, skillName };
    skillRefs.set(installedItemKey({ kind: 'skill', ...ref }), ref);
  }
  for (const { marketplaceId, pluginName } of selections.pluginRefs) {
    const ref = { marketplaceId, pluginName };
    pluginRefs.set(installedItemKey({ kind: 'plugin', ...ref }), ref);
  }
  for (const collectionId of selections.collectionIds) {
    if (policy.isDisabled({ kind: 'collection', collectionId })) continue;
    const members = await readCollectionMembers(dataRoot, collectionId);
    if (!members) continue;
    for (const ref of members.skills) {
      const key = installedItemKey({ kind: 'skill', ...ref });
      if (!skillRefs.has(key)) skillRefs.set(key, ref);
    }
    for (const ref of members.plugins) {
      const key = installedItemKey({ kind: 'plugin', ...ref });
      if (!pluginRefs.has(key)) pluginRefs.set(key, ref);
    }
  }
  for (const [key, ref] of Array.from(skillRefs)) {
    if (
      policy.isDisabled({ kind: 'skill', ...ref }) ||
      excludedSkillKeys.has(`${ref.sourceId}/${ref.skillName}`)
    ) {
      skillRefs.delete(key);
    }
  }
  for (const [key, ref] of Array.from(pluginRefs)) {
    if (policy.isDisabled({ kind: 'plugin', ...ref })) {
      pluginRefs.delete(key);
    }
  }
  return {
    skillRefs: Array.from(skillRefs.values()),
    pluginRefs: Array.from(pluginRefs.values()),
  };
}

function withSelectionEntry(
  selections: CatalogInvocableInventoryResolveParams['selections'],
  entry: InvocableInventoryEntry,
): CatalogInvocableInventoryResolveParams['selections'] {
  if (entry.enableRef.kind === 'none') return selections;
  if (entry.enableRef.kind === 'skill') {
    const skillRef = entry.enableRef;
    const exists = selections.skillRefs.some(
      (ref) =>
        ref.sourceId === skillRef.sourceId &&
        ref.skillName === skillRef.skillName,
    );
    return exists
      ? selections
      : { ...selections, skillRefs: [...selections.skillRefs, skillRef] };
  }
  const pluginRef = entry.enableRef;
  const exists = selections.pluginRefs.some(
    (ref) =>
      ref.marketplaceId === pluginRef.marketplaceId &&
      ref.pluginName === pluginRef.pluginName,
  );
  return exists
    ? selections
    : { ...selections, pluginRefs: [...selections.pluginRefs, pluginRef] };
}

function refuseUnavailable(message: string): never {
  throw new InvocableInventoryRefusalError(
    'failed_precondition',
    'core.catalog.invocableInventory.itemUnavailable',
    message,
  );
}

/**
 * Data-root composition for `core.catalog.invocableInventory.{load,refresh,resolve}`
 * (CAN-9911). Single writer of `<data>/invocable-inventory-cache.json`.
 */
export function createDataRootInvocableInventoryRuntime(
  options: DataRootInvocableInventoryOptions,
): {
  readonly module: RuntimeModule;
  readonly drain: () => Promise<void>;
  /** The installed-item policy this inventory reads, for the catalog snapshot (CAN-9911 T05). */
  readonly readDisabledPolicy: (
    extraDisabledPluginRefs?: readonly {
      readonly marketplaceId: string;
      readonly pluginName: string;
    }[],
  ) => Promise<InvocableInventoryDisabledPolicy>;
} {
  const env = options.environment ?? process.env;
  const os = options.os;
  const brandDisplayName = options.brandDisplayName ?? 'Canopy';
  const resolveBundledDir = (): string | undefined =>
    options.bundledSkillsDir ?? options.resolveBundledSkillsDir?.();
  const store = createInvocableInventoryStore({
    dataRoot: options.dataRoot,
    ...(options.flushDirectory
      ? { flushDirectory: options.flushDirectory }
      : {}),
  });

  async function discoverInherited(): Promise<InheritedCursorCapabilities> {
    try {
      return await discoverInheritedCursorCapabilities(
        resolveInheritedRoots(
          env,
          os,
          options.brandId,
          options.resolveCodexHome,
        ),
      );
    } catch {
      return emptyInheritedCursorCapabilities();
    }
  }

  async function buildCache(): Promise<InvocableInventoryCacheRecord> {
    const entries: InvocableInventoryEntry[] = [];
    const bundledSkillsDir = resolveBundledDir();
    const skills = await readLocalSkills(
      options.dataRoot,
      bundledSkillsDir,
      brandDisplayName,
      os,
    );
    const codexGeneratedSkillNames = codexAggregateSkillInvocationNamesForRefs(
      options.dataRoot,
      bundledSkillsDir,
      os,
      skills.map((skill) => ({
        sourceId: skill.sourceId,
        skillName: skill.name,
      })),
      options.brandId,
    );
    for (const skill of skills) {
      if (skill.userInvocable) {
        for (const provider of ['claude', 'ollama'] as const) {
          const displayName = `/${skill.name}`;
          entries.push({
            id: entryId([provider, 'skill', skill.sourceId, skill.name]),
            provider,
            kind: 'skill',
            name: skill.name,
            displayName,
            description: skill.description,
            insertText: `${displayName} `,
            invocationKey: displayName,
            enableRef: {
              kind: 'skill',
              sourceId: skill.sourceId,
              skillName: skill.name,
            },
            sourceLabel: skill.source,
          });
        }
        const cursorSource: CursorInvocationSource = {
          kind: 'skill',
          sourceId: skill.sourceId,
          skillName: skill.name,
        };
        const cursorId = assignCursorInvocationIds([cursorSource]).get(
          cursorInvocationKey(cursorSource),
        );
        if (cursorId) {
          const invocationKey = `/${cursorId}`;
          entries.push({
            id: entryId(['cursor', 'skill', skill.sourceId, skill.name]),
            provider: 'cursor',
            kind: 'skill',
            name: skill.name,
            displayName: invocationKey,
            description: skill.description,
            insertText: `${invocationKey} `,
            invocationKey,
            enableRef: {
              kind: 'skill',
              sourceId: skill.sourceId,
              skillName: skill.name,
            },
            sourceLabel: skill.source,
          });
        }
      }

      const generatedName = codexGeneratedSkillNames.get(
        `${skill.sourceId}/${skill.name}`,
      );
      if (!generatedName) continue;
      const displayName = `$${BUILTIN_APP_PLUGIN_NAME}:${generatedName}`;
      entries.push({
        id: entryId(['codex', 'skill', skill.sourceId, skill.name]),
        provider: 'codex',
        kind: 'skill',
        name: skill.name,
        displayName,
        description: skill.description,
        insertText: `${displayName} `,
        invocationKey: displayName,
        enableRef: {
          kind: 'skill',
          sourceId: skill.sourceId,
          skillName: skill.name,
        },
        sourceLabel: skill.source,
      });
    }

    const pluginsCache = await readPluginsCacheWithOverlay(options.dataRoot);
    if (pluginsCache.available) {
      for (const marketplace of pluginsCache.marketplaces) {
        for (const plugin of marketplace.plugins) {
          addClaudeLikePluginEntries(entries, 'claude', plugin);
          addClaudeLikePluginEntries(entries, 'ollama', plugin);
          addCodexPluginEntries(entries, plugin);
          addCursorPluginEntries(entries, plugin);
        }
      }
    }

    const inherited = await discoverInherited();
    addInheritedCursorEntries(entries, inherited);

    const cursorEntries = entries.filter(
      (entry) => entry.provider === 'cursor',
    );
    for (const provider of ['copilot', 'opencode'] as const) {
      entries.push(
        ...cursorEntries.map((entry) => ({
          ...entry,
          id: entryId([provider, entry.id]),
          provider,
        })),
      );
    }
    entries.push(
      ...cursorEntries
        .filter((entry) => entry.enableRef.kind !== 'none')
        .map((entry) => ({
          ...entry,
          id: entryId(['antigravity', entry.id]),
          provider: 'antigravity' as const,
        })),
    );

    return fitInvocableInventoryCache({
      version: INVOCABLE_INVENTORY_CACHE_VERSION,
      builtAt: new Date().toISOString(),
      entries,
      inheritedFingerprint: inherited.fingerprint,
    });
  }

  async function resolveSelection(
    params: CatalogInvocableInventoryResolveParams,
  ): Promise<CatalogInvocableInventoryResolveResult> {
    const roots = resolveInheritedRoots(
      env,
      os,
      options.brandId,
      options.resolveCodexHome,
    );
    const policy = await readDaemonDisabledPolicy(
      options.dataRoot,
      roots.claudeConfigDir,
      params.extraDisabledPluginRefs,
    );
    if (
      params.entry.enableRef.kind !== 'none' &&
      policy.isDisabled(params.entry.enableRef)
    ) {
      throw new InvocableInventoryRefusalError(
        'failed_precondition',
        'core.catalog.invocableInventory.itemDisabled',
        'Selected item is Disabled.',
      );
    }
    const { entry, providerType } = params;
    if (entry.provider !== providerType) {
      throw new InvocableInventoryRefusalError(
        'invalid_argument',
        'core.catalog.invocableInventory.providerMismatch',
        'Inventory row provider does not match this session.',
      );
    }
    const validKindPairing =
      (entry.kind === 'skill' && entry.enableRef.kind === 'skill') ||
      ((entry.kind === 'plugin_skill' || entry.kind === 'plugin_command') &&
        entry.enableRef.kind === 'plugin') ||
      ((entry.kind === 'inherited_skill' ||
        entry.kind === 'inherited_command') &&
        entry.enableRef.kind === 'none');
    if (!validKindPairing) {
      refuseUnavailable('Inventory row kind does not match its reference.');
    }

    const bundledSkillsDir = resolveBundledDir();
    const excludedSkills = new Set(params.excludedSkillKeys ?? []);
    const pluginsCache = await readPluginsCacheWithOverlay(options.dataRoot);
    const marketplaces = pluginsCache.available
      ? pluginsCache.marketplaces
      : [];

    if (
      providerType === 'cursor' ||
      providerType === 'copilot' ||
      providerType === 'opencode' ||
      providerType === 'antigravity'
    ) {
      const inherited =
        providerType === 'antigravity'
          ? emptyInheritedCursorCapabilities()
          : await discoverInherited();
      let own: CursorInvocationSource;
      let ownInheritedDir: string | undefined;
      if (entry.enableRef.kind === 'skill') {
        const ref = entry.enableRef;
        if (excludedSkills.has(`${ref.sourceId}/${ref.skillName}`)) {
          refuseUnavailable('Skill unavailable (context-mismatch)');
        }
        const located = resolveSkillDirForRef(
          options.dataRoot,
          bundledSkillsDir,
          os,
          ref,
          options.brandId,
        );
        const meta = located ? readSkillMeta(located.root, located.dir) : null;
        if (!meta) {
          refuseUnavailable('Selected skill is no longer installed.');
        }
        if (!meta.userInvocable) {
          refuseUnavailable('Selected skill is not user invocable.');
        }
        own = {
          kind: 'skill',
          sourceId: ref.sourceId,
          skillName: ref.skillName,
        };
      } else if (entry.enableRef.kind === 'plugin') {
        const plugin = marketplacePlugin(
          marketplaces,
          entry.enableRef.marketplaceId,
          entry.enableRef.pluginName,
        );
        const installed = plugin ? cursorPluginDiskSources(plugin) : null;
        if (!installed) {
          refuseUnavailable('Selected plugin is no longer installed.');
        }
        const member = installed.find(
          (item) =>
            item.invocable &&
            item.kind === entry.kind &&
            item.name === entry.name,
        );
        if (!member) {
          refuseUnavailable(
            entry.kind === 'plugin_skill'
              ? 'Selected plugin skill is no longer available.'
              : 'Selected plugin command is no longer available.',
          );
        }
        own = member.source;
      } else {
        const match = inheritedEntryForRow(inherited, entry);
        if (!match) {
          refuseUnavailable('Inherited entry is no longer available.');
        }
        own = match.source;
        ownInheritedDir = match.sourceDir;
      }

      const mergedSelections = withSelectionEntry(params.selections, entry);
      const effective = await resolveEffectiveRefsForInventory(
        options.dataRoot,
        mergedSelections,
        policy,
        excludedSkills,
      );
      const sources: CursorInvocationSource[] = [];
      const selectedSkillDirs = new Map<string, CursorInvocationSource>();
      for (const ref of effective.skillRefs) {
        const dir = cursorSkillSourceDir(
          options.dataRoot,
          bundledSkillsDir,
          os,
          ref,
          options.brandId,
        );
        if (dir === null) continue;
        const source: CursorInvocationSource = {
          kind: 'skill',
          sourceId: ref.sourceId,
          skillName: ref.skillName,
        };
        sources.push(source);
        selectedSkillDirs.set(dir, source);
      }
      const addPluginSources = (items: readonly CursorPluginSource[]): void => {
        for (const item of items) {
          sources.push(item.source);
          if (item.sourceDir !== undefined) {
            selectedSkillDirs.set(item.sourceDir, item.source);
          }
        }
      };
      for (const ref of effective.pluginRefs) {
        const plugin = marketplacePlugin(
          marketplaces,
          ref.marketplaceId,
          ref.pluginName,
        );
        if (!plugin) continue;
        addPluginSources(cursorPluginDiskSources(plugin) ?? []);
      }
      for (const ref of providerType === 'antigravity'
        ? []
        : inheritedClaudePluginRefs(
            marketplaces,
            effective,
            params.chatTombstones,
            readClaudeEnabledPluginsWithScope(
              roots.claudeConfigDir,
              params.claudeProjectScope,
            ),
            policy.disabledPluginRefs,
          )) {
        if (!isPluginInstallRoot(ref.installPath)) continue;
        addPluginSources(
          cursorPluginSourcesAt(
            ref.installPath,
            'claude',
            ref.marketplaceId,
            ref.pluginName,
          ),
        );
      }
      if (ownInheritedDir !== undefined) {
        const retained = selectedSkillDirs.get(ownInheritedDir);
        if (retained) own = retained;
      }
      sources.push(...inheritedSources(inherited, selectedSkillDirs));
      const id = assignCursorInvocationIds(sources).get(
        cursorInvocationKey(own),
      );
      if (!id) {
        refuseUnavailable(
          'Selected row could not be resolved for this provider.',
        );
      }
      const invocationKey = `/${id}`;
      return { insertText: `${invocationKey} `, invocationKey };
    }

    if (entry.enableRef.kind === 'none') {
      refuseUnavailable(
        'Inherited rows belong to Cursor, Copilot and OpenCode chats.',
      );
    }

    if (entry.kind === 'skill') {
      if (entry.enableRef.kind !== 'skill') {
        refuseUnavailable('Inventory row is not a standalone skill.');
      }
      const ref = entry.enableRef;
      if (excludedSkills.has(`${ref.sourceId}/${ref.skillName}`)) {
        refuseUnavailable('Skill unavailable (context-mismatch)');
      }
      const located = resolveSkillDirForRef(
        options.dataRoot,
        bundledSkillsDir,
        os,
        ref,
        options.brandId,
      );
      const meta = located ? readSkillMeta(located.root, located.dir) : null;
      if (!meta) {
        refuseUnavailable('Selected skill is no longer installed.');
      }
      if (providerType !== 'codex' && !meta.userInvocable) {
        refuseUnavailable('Selected skill is not user invocable.');
      }
      if (providerType !== 'codex') {
        const invocationKey = `/${ref.skillName}`;
        return { insertText: `${invocationKey} `, invocationKey };
      }
      const mergedSelections = withSelectionEntry(params.selections, entry);
      const effective = await resolveEffectiveRefsForInventory(
        options.dataRoot,
        mergedSelections,
        policy,
        excludedSkills,
      );
      const generatedNames = codexAggregateSkillInvocationNamesForRefs(
        options.dataRoot,
        bundledSkillsDir,
        os,
        effective.skillRefs,
        options.brandId,
      );
      const generatedName = generatedNames.get(
        `${ref.sourceId}/${ref.skillName}`,
      );
      if (!generatedName) {
        refuseUnavailable('Selected skill could not be resolved for Codex.');
      }
      const invocationKey = `$${BUILTIN_APP_PLUGIN_NAME}:${generatedName}`;
      return { insertText: `${invocationKey} `, invocationKey };
    }

    if (entry.enableRef.kind !== 'plugin') {
      refuseUnavailable('Selected plugin is no longer installed.');
    }
    const plugin = marketplacePlugin(
      marketplaces,
      entry.enableRef.marketplaceId,
      entry.enableRef.pluginName,
    );
    if (!plugin) {
      refuseUnavailable('Selected plugin is no longer installed.');
    }

    if (providerType === 'claude' || providerType === 'ollama') {
      if (plugin.providerSupport.claude !== 'native') {
        refuseUnavailable('Plugin is no longer available for this provider.');
      }
      if (entry.kind === 'plugin_skill') {
        const skill = findSkill(plugin.facets.claude, entry.name);
        if (!skill || !pluginSkillInvocable(skill)) {
          refuseUnavailable('Selected plugin skill is no longer available.');
        }
        const invocationKey = `/${plugin.name}:${entry.name}`;
        return { insertText: `${invocationKey} `, invocationKey };
      }
      const command = findCommand(plugin.facets.claude, entry.name);
      if (!command) {
        refuseUnavailable('Selected plugin command is no longer available.');
      }
      const invocationKey = `/${entry.name}`;
      return { insertText: `${invocationKey} `, invocationKey };
    }

    if (entry.kind === 'plugin_skill') {
      if (plugin.providerSupport.codex === 'none') {
        refuseUnavailable('Plugin is no longer available for Codex.');
      }
      const nativeSkill = findSkill(plugin.facets.codex, entry.name);
      if (nativeSkill) {
        const pluginName = facetPluginName(plugin, plugin.facets.codex);
        const invocationKey = `$${pluginName}:${entry.name}`;
        return { insertText: `${invocationKey} `, invocationKey };
      }
      if (plugin.codexCompatDisabled === true) {
        refuseUnavailable('Plugin is no longer available for Codex.');
      }
      const compatSkill = findSkill(
        plugin.facets.codexCompatibility,
        entry.name,
      );
      const claudeSkill = findSkill(plugin.facets.claude, entry.name);
      if (compatSkill && claudeSkill) {
        const pluginName = facetPluginName(
          plugin,
          plugin.facets.codexCompatibility,
        );
        const invocationKey = `$${pluginName}:${entry.name}`;
        return { insertText: `${invocationKey} `, invocationKey };
      }
      refuseUnavailable('Selected plugin skill is no longer available.');
    }

    // Codex plugin_command
    if (
      plugin.providerSupport.codex === 'none' ||
      plugin.codexCompatDisabled === true
    ) {
      refuseUnavailable('Plugin is no longer available for Codex.');
    }
    const claudeFacet = plugin.facets.claude;
    const compatFacet = plugin.facets.codexCompatibility;
    if (!claudeFacet || !compatFacet?.details || !entry.sourceName) {
      refuseUnavailable('Selected plugin command is not prepared for Codex.');
    }
    const command = findCommand(claudeFacet, entry.sourceName);
    if (!command) {
      refuseUnavailable('Selected plugin command is no longer available.');
    }
    const plan = buildProjectionPlanFromFacet(plugin, claudeFacet);
    if (!plan) {
      refuseUnavailable('Selected plugin command source could not be read.');
    }
    const generatedName = plan.generatedCommandNames.get(entry.sourceName);
    if (!generatedName || !findSkill(compatFacet, generatedName)) {
      refuseUnavailable('Selected plugin command is not available in Codex.');
    }
    const pluginName = facetPluginName(plugin, compatFacet);
    const invocationKey = `$${pluginName}:${generatedName}`;
    return { insertText: `${invocationKey} `, invocationKey };
  }

  const readDisabledPolicy = (
    extra?: readonly { marketplaceId: string; pluginName: string }[],
  ): Promise<DaemonDisabledPolicy> => {
    const roots = resolveInheritedRoots(
      env,
      os,
      options.brandId,
      options.resolveCodexHome,
    );
    return readDaemonDisabledPolicy(
      options.dataRoot,
      roots.claudeConfigDir,
      extra,
    );
  };
  const runtime = createCoreInvocableInventoryRuntime({
    store,
    buildCache,
    readDisabledPolicy,
    checkInheritedFingerprint: async () => {
      const inherited = await discoverInherited();
      return inherited.fingerprint;
    },
    resolveSelection,
    listForChat: async (params, load) => {
      const listForChat = options.listForChat?.();
      if (!listForChat)
        throw new Error('The chat inventory list is not attached.');
      return listForChat(params, load);
    },
    resolveForChat: async (params, ops) => {
      const resolveForChat = options.resolveForChat?.();
      if (!resolveForChat) throw new Error('The chat inventory resolve is not attached.'); // prettier-ignore
      return resolveForChat(params, ops);
    },
    now: options.now,
    logWarn: options.logWarn,
  });
  return { ...runtime, readDisabledPolicy };
}

export function createDataRootInvocableInventoryModule(
  options: DataRootInvocableInventoryOptions,
): RuntimeModule {
  return createDataRootInvocableInventoryRuntime(options).module;
}
