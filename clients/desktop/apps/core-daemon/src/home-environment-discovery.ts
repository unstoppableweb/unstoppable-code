import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
  win32,
} from 'node:path';
import { isSea } from 'node:sea';
import {
  locateBundledExecutable,
  type BundledGhLocation,
} from '@canopy/core-platform/bundled-gh';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { discoverProjectSlashCommands } from '@canopy/core-runtime/node/agent/project-slash-command-discovery';
import type { ChatPluginStore } from '@canopy/core-runtime/node/catalog/chat-plugins/chat-plugin-store';
import { createCodexAdminClient } from '@canopy/core-runtime/node/catalog/codex-admin-client';
import {
  BUILTIN_APP_PLUGIN_NAME,
  codexAggregateSkillInvocationNamesForRefs,
  resolveSkillDirForRef,
} from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import type { ProviderLaunchPort } from '@canopy/core-runtime/node/catalog/provider-launch';
import { isPathInside } from '@canopy/core-runtime/node/path-safety';
import type { VaultFamilyAuthority } from '@canopy/core-runtime/node/vault/github-credential-authority';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault/user-environment-copy';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutNameOfRow,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
  type ConfiguredMember,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import {
  readWorktreeList,
  type WorkspaceWorktreeReadRow,
} from '@canopy/core-runtime/node/workspace/read-formats';
import type {
  HomeEnvironmentDiscoveryPorts,
  HomeProviderDiscoveryRequest,
} from '@canopy/core-runtime/node/workspace/home-environment-discover';
import type { CoreWorkspaceHomeEnvironmentRuntimePorts } from '@canopy/core-runtime/node/workspace/reference-repo-module';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { sharedMarketplaceGuardArgs } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  effectiveClaudeConfigDir,
  evaluateClaudeModAdmission,
  findClaudeProjectGitRoot,
  inspectClaudePluginHooks,
  listClaudeAutoLoadedPlugins,
  mergeClaudeModAdmissionSettings,
  type ClaudeModPluginInput,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { projectClaudePluginForLaunch } from '@canopy/execution-engine/node/plugins/claude-mod-projection';
import { isUsablePluginCopyAsync } from '@canopy/execution-engine/node/plugins/plugin-copy';
import {
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { isClaudeModPluginId } from '@canopy/protocol/claude-mods/admission';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type {
  CoreWorkspaceHomeEnvironmentDiscovery,
  CoreWorkspaceHomeEnvironmentMcpServerStatus,
  CoreWorkspaceHomeEnvironmentSkippedMod,
  CoreWorkspaceHomeEnvironmentSlashCommand,
} from '@canopy/protocol/canopy-core';
import type { InstalledItemRef } from '@canopy/protocol/installed-items';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { PluginCopyProvenance } from '@canopy/protocol/plugins';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  isAdvisorDiscoveryScope,
  withSelectedMcpServersUnavailable,
  type SelectedMcpServerRef,
} from './app-advisor-environment';
import type { DaemonBotsCoreBundle } from './bots';
import type { DaemonDiscoverySelections } from './catalog-selection';
import { resolveDaemonClaudeBinaryPath } from './claude-worker-launch-env';
import {
  applyDaemonGuardedChildEnv,
  createDaemonEgressPolicy,
  type DaemonEgressPolicy,
} from './egress-policy';
import { brandEnvPrefixesFor } from './hook-runs';
import type {
  ClaudeDiscoveryQueryFn,
  ClaudeDiscoverySettingSource,
  getClaudeNativeMemoryOptions,
  startClaudeDiscoveryQuery,
} from './home-environment-claude-discovery-worker';
import type { DaemonOllama } from './ollama';
import { resolveDaemonBundledSkillsDir } from './plugin-reads';
import type { DaemonPreferenceDocument } from './preferences';

const DEFAULT_TIMEOUT_MS = 30_000;
const DISCOVERY_STDERR_TAIL_LINES = 20;
const EMPTY_MCP_CONFIG_ARGS = ['-c', 'mcp_servers={}'] as const;
const FRONTMATTER_RE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;
const SIMPLE_SCALAR_RE = /^(name|description|user-invocable)\s*:\s*(.*)$/;

interface ClaudeDiscoveryWorker {
  readonly getClaudeNativeMemoryOptions: typeof getClaudeNativeMemoryOptions;
  readonly startClaudeDiscoveryQuery: typeof startClaudeDiscoveryQuery;
}
let claudeDiscoveryWorker: Promise<ClaudeDiscoveryWorker> | undefined;

/**
 * The Claude SDK discovery leaf, loaded on the first Claude discovery like
 * `agent-claude-turn-harness.ts`: the SDK's graph has load-time effects that
 * fail at module init in the bundled daemon, so it stays off the eager path.
 */
function loadClaudeDiscoveryWorker(): Promise<ClaudeDiscoveryWorker> {
  claudeDiscoveryWorker ??=
    import('./home-environment-claude-discovery-worker');
  return claudeDiscoveryWorker;
}

interface DiscoveryCollectionRecord {
  readonly skillRefs?: readonly {
    readonly sourceId: string;
    readonly skillName: string;
  }[];
  readonly pluginRefs?: readonly {
    readonly marketplaceId: string;
    readonly pluginName: string;
  }[];
  /** CAN-9909: the Collection's standalone MCP servers. */
  readonly mcpServerRefs?: readonly SelectedMcpServerRef[];
}

/** The inventory's installed-item policy: skills, plugins and Collections. */
interface DiscoveryDisabledPolicy {
  isDisabled(ref: InstalledItemRef): boolean;
}

interface ClaudeLaunchPlugin {
  readonly type: 'local';
  readonly path: string;
  readonly pluginId?: string;
}

export interface DaemonHomeEnvironmentDiscoveryTesting {
  readonly discoverProvider?: HomeEnvironmentDiscoveryPorts['discoverProvider'];
  readonly claudeQuery?: ClaudeDiscoveryQueryFn;
  readonly resolveBinaries?: () => {
    readonly claudeBinaryPath: string;
    readonly ripgrepBinaryPath: string;
  };
  readonly timeoutMs?: number;
}

export interface DaemonHomeEnvironmentDiscoveryOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly arch?: string;
  readonly brandId?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly bots?: () => DaemonBotsCoreBundle | undefined;
  /**
   * The App Advisor instructions store's scaffold (its single writer), run
   * under the admitted discovery request; `checkNotEnded` throws once the
   * request ends.
   */
  readonly scaffoldAppAdvisorHome?: (
    checkNotEnded: () => void,
  ) => Promise<void>;
  readonly preferences?: () => DaemonPreferenceDocument | undefined;
  /**
   * The chat selection layers (`catalog-selection`): attached once the
   * catalog selection composes; absent, discovery is refused.
   */
  readonly discoverySelections?: () => DaemonDiscoverySelections | undefined;
  readonly readCollection?: (
    collectionId: string,
  ) => Promise<DiscoveryCollectionRecord | null>;
  readonly readDisabledPolicy?: () => Promise<DiscoveryDisabledPolicy>;
  readonly chatPluginStore?: () => ChatPluginStore | undefined;
  readonly featureFlagEnabled?: (flagKey: string) => boolean;
  readonly userEnvironmentInjector?: () =>
    | UserEnvironmentInjectorPort
    | undefined;
  readonly githubPatAuthority?: () => VaultFamilyAuthority | undefined;
  readonly ollama?: () => DaemonOllama | undefined;
  readonly codexLauncher?: () => ProviderLaunchPort | undefined;
  /**
   * The W5 host's commit observations. Each one rechecks a running worktree
   * discovery's row, so a commit that archives, deletes or unsettles it
   * cancels the discovery. Retirement that starts before its commit is
   * Electron main's (it owns that state): main refuses to send and aborts
   * the request, which cancels it here.
   */
  readonly w5Commits?: () =>
    | {
        observe(listener: () => void): () => void;
      }
    | undefined;
  /**
   * Decides the discovery CLI's guarded child opt-outs; the build's own
   * policy when omitted.
   */
  readonly egressPolicy?: DaemonEgressPolicy;
  readonly testing?: DaemonHomeEnvironmentDiscoveryTesting;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readArray(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function parsePluginCopyProvenance(
  value: unknown,
): PluginCopyProvenance | undefined {
  if (!isRecord(value)) return undefined;
  const sourceUrl = readString(value, 'sourceUrl');
  const installedAt = readString(value, 'installedAt');
  if (sourceUrl === undefined || installedAt === undefined) return undefined;
  const commit = readString(value, 'commit');
  const manifestRequired = readBoolean(value, 'manifestRequired');
  const sourceIdentityComplete = readBoolean(value, 'sourceIdentityComplete');
  const marketplaceEntryName = readString(value, 'marketplaceEntryName');
  const installedName = readString(value, 'installedName');
  const reinstalled = readBoolean(value, 'reinstalled');
  const remoteSourceRestricted = readBoolean(value, 'remoteSourceRestricted');
  return {
    sourceUrl,
    installedAt,
    ...(commit !== undefined ? { commit } : {}),
    ...(manifestRequired !== undefined ? { manifestRequired } : {}),
    ...(sourceIdentityComplete !== undefined ? { sourceIdentityComplete } : {}),
    ...(marketplaceEntryName !== undefined ? { marketplaceEntryName } : {}),
    ...(installedName !== undefined ? { installedName } : {}),
    ...(reinstalled !== undefined ? { reinstalled } : {}),
    ...(remoteSourceRestricted !== undefined ? { remoteSourceRestricted } : {}),
  };
}

async function resolveCachedPluginFacetPath(
  facetValue: unknown,
  marketplaceInstallLocation: string | undefined,
): Promise<string | null> {
  if (!isRecord(facetValue)) return null;
  const provenance = parsePluginCopyProvenance(facetValue.provenance);
  const externalSource = isRecord(facetValue.externalSource)
    ? facetValue.externalSource
    : undefined;
  const externalSourceUrl = externalSource
    ? readString(externalSource, 'url')
    : undefined;

  const cachePath = readString(facetValue, 'cachePath');
  if (
    cachePath &&
    isAbsolute(cachePath) &&
    existsSync(cachePath) &&
    (await isUsablePluginCopyAsync(cachePath, provenance))
  ) {
    return cachePath;
  }

  const installLocation = readString(facetValue, 'installLocation');
  if (
    !externalSourceUrl &&
    installLocation &&
    isAbsolute(installLocation) &&
    existsSync(installLocation) &&
    (await isUsablePluginCopyAsync(installLocation, provenance))
  ) {
    return installLocation;
  }

  const sourcePath = readString(facetValue, 'sourcePath');
  if (sourcePath) {
    let resolvedPath: string | null = null;
    if (isAbsolute(sourcePath)) {
      resolvedPath = resolve(sourcePath);
    } else if (marketplaceInstallLocation) {
      const candidate = resolve(marketplaceInstallLocation, sourcePath);
      if (isPathInside(marketplaceInstallLocation, candidate)) {
        resolvedPath = candidate;
      }
    }
    if (
      resolvedPath &&
      existsSync(resolvedPath) &&
      (await isUsablePluginCopyAsync(resolvedPath, provenance))
    ) {
      return resolvedPath;
    }
  }

  return null;
}

/**
 * Parses a Codex app server `skills/list` JSON-RPC result into slash command
 * rows, matching `parseSkillsListPayload` in `app-server-client.ts`.
 */
export function parseCodexSkillsListPayload(
  value: unknown,
): CoreWorkspaceHomeEnvironmentSlashCommand[] | null {
  if (!isRecord(value)) return null;
  const entries = readArray(value, 'data');
  const skills = new Map<string, CoreWorkspaceHomeEnvironmentSlashCommand>();
  for (const rawEntry of entries) {
    if (!isRecord(rawEntry)) return null;
    for (const rawSkill of readArray(rawEntry, 'skills')) {
      if (!isRecord(rawSkill)) return null;
      const name = readString(rawSkill, 'name');
      const description = readString(rawSkill, 'description');
      const shortDescription = readString(rawSkill, 'shortDescription');
      const enabled = readBoolean(rawSkill, 'enabled');
      if (
        typeof name !== 'string' ||
        typeof description !== 'string' ||
        typeof enabled !== 'boolean'
      ) {
        return null;
      }
      if (!enabled || skills.has(name)) continue;
      const iface = rawSkill.interface;
      const ifaceShort = isRecord(iface)
        ? readString(iface, 'shortDescription')
        : undefined;
      skills.set(name, {
        name,
        description: ifaceShort ?? shortDescription ?? description,
        displayName: `$${name}`,
        insertText: `$${name} `,
      });
    }
  }
  return Array.from(skills.values());
}

function parseSimpleSkillFrontmatter(content: string): {
  name?: string;
  description?: string;
  userInvocable?: boolean;
} {
  const match = content.match(FRONTMATTER_RE);
  if (!match) return {};
  const result: {
    name?: string;
    description?: string;
    userInvocable?: boolean;
  } = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const field = line.match(SIMPLE_SCALAR_RE);
    if (!field) continue;
    const key = field[1];
    let raw = field[2].trim();
    if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      raw = raw.slice(1, -1);
    }
    if (key === 'user-invocable') {
      if (raw.toLowerCase() === 'false') result.userInvocable = false;
      else if (raw.toLowerCase() === 'true') result.userInvocable = true;
    } else if (key === 'name' && raw.length > 0) {
      result.name = raw;
    } else if (key === 'description') {
      result.description = raw;
    }
  }
  return result;
}

/**
 * Reads thread-scoped Codex plugin skills directly from an immutable plugin
 * root's `.codex-plugin/plugin.json` and `skills/<name>/SKILL.md`.
 */
export async function readSelectedCodexRootSkills(
  rootPath: string,
): Promise<CoreWorkspaceHomeEnvironmentSlashCommand[]> {
  const manifestPath = join(rootPath, '.codex-plugin', 'plugin.json');
  const manifestStat = await lstat(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) return [];
  const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  const pluginName =
    isRecord(manifest) && typeof manifest.name === 'string'
      ? manifest.name.trim()
      : '';
  if (!pluginName) return [];

  const skillsPath = join(rootPath, 'skills');
  const skillsStat = await lstat(skillsPath);
  if (!skillsStat.isDirectory() || skillsStat.isSymbolicLink()) return [];

  const commands: CoreWorkspaceHomeEnvironmentSlashCommand[] = [];
  const entries = await readdir(skillsPath, { withFileTypes: true });
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    try {
      const skillPath = join(skillsPath, entry.name, 'SKILL.md');
      const skillStat = await lstat(skillPath);
      if (!skillStat.isFile() || skillStat.isSymbolicLink()) continue;
      const frontmatter = parseSimpleSkillFrontmatter(
        await readFile(skillPath, 'utf8'),
      );
      if (frontmatter.userInvocable === false) continue;
      const skillName = frontmatter.name?.trim() || entry.name;
      const qualifiedName = `${pluginName}:${skillName}`;
      commands.push({
        name: qualifiedName,
        description: frontmatter.description ?? '',
        displayName: `$${qualifiedName}`,
        insertText: `$${qualifiedName} `,
      });
    } catch {
      // Malformed skill must not hide other selected capabilities.
    }
  }
  return commands;
}

function skillKey(ref: { sourceId: string; skillName: string }): string {
  return `${ref.sourceId}/${ref.skillName}`;
}

function pluginKey(ref: { marketplaceId: string; pluginName: string }): string {
  return `${ref.marketplaceId}/${ref.pluginName}`;
}

function findExecutableOnPath(
  name: string,
  os: PlatformOperatingSystem,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const pathValue = os === 'win32' ? (env.Path ?? env.PATH) : env.PATH;
  if (!pathValue) return undefined;
  const sep = os === 'win32' ? ';' : delimiter;
  for (const rawDir of pathValue.split(sep)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = os === 'win32' ? win32.join(dir, name) : join(dir, name);
    if (
      (os === 'win32' ? win32.isAbsolute(candidate) : isAbsolute(candidate)) &&
      existsSync(candidate)
    ) {
      return candidate;
    }
  }
  return undefined;
}

export async function resolveDaemonDiscoveryBinaries(options: {
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The daemon's brand; its own prefix wins over `CANOPY_` (default canopy). */
  readonly brandId?: string;
  readonly location?: BundledGhLocation;
}): Promise<{
  readonly claudeBinaryPath: string;
  readonly ripgrepBinaryPath: string;
}> {
  const location: BundledGhLocation = options.location ?? {
    isSea: isSea(),
    execPath: process.execPath,
    argv1: process.argv[1],
    platform: options.os,
    arch: options.arch,
  };
  const ext = options.os === 'win32' ? '.exe' : '';
  const claudeBinaryPath = await resolveDaemonClaudeBinaryPath({
    ...location,
    os: options.os,
    environment: options.environment,
    // Pre-CAN-9912 order: <BRAND>_CLAUDE_BINARY_PATH, then
    // CANOPY_CLAUDE_BINARY_PATH, then CLAUDE_CODE_EXECUTABLE.
    brand: {
      envCandidates: (suffix) =>
        brandEnvPrefixesFor(options.brandId ?? 'canopy').map(
          (prefix) => `${prefix}_${suffix}`,
        ),
    },
  });
  const rgFromEnv =
    options.environment.CANOPY_RG_BINARY_PATH ??
    options.environment.UNSTOPPABLE_CODE_RG_BINARY_PATH;

  const ripgrepBinaryPath =
    (rgFromEnv && existsSync(rgFromEnv) ? rgFromEnv : null) ??
    locateBundledExecutable('rg', location) ??
    (!location.isSea
      ? findExecutableOnPath(`rg${ext}`, options.os, options.environment)
      : undefined) ??
    `rg${ext}`;

  return { claudeBinaryPath, ripgrepBinaryPath };
}

function appendLoopbackNoProxy(existing: string | undefined): string {
  const required = ['localhost', '127.0.0.1', '::1'];
  const entries = (existing ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const lower = new Set(entries.map((item) => item.toLowerCase()));
  for (const host of required) {
    if (!lower.has(host)) {
      entries.push(host);
      lower.add(host);
    }
  }
  return entries.join(',');
}

export function buildClaudeDiscoveryEnvironment(options: {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly os: PlatformOperatingSystem;
  readonly binDir?: string;
  readonly safeProjectDiscovery: boolean;
  readonly userEnvironment?: Readonly<Record<string, string>>;
  readonly githubPat?: string | null;
  readonly envOverride?: Readonly<Record<string, string>>;
  readonly egressPolicy?: DaemonEgressPolicy;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(options.baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    // Strip inherited Claude plugin dirs and Electron crashpad pipes.
    if (
      upper.startsWith('CLAUDE_PLUGIN_') ||
      upper === 'ELECTRON_CRASHPAD_PIPE_NAME' ||
      upper === 'GOOGLE_CRASHPAD_PIPE_NAME'
    ) {
      continue;
    }
    if (options.safeProjectDiscovery && upper === 'GH_TOKEN') {
      continue;
    }
    env[key] = value;
  }

  if (!options.safeProjectDiscovery) {
    if (options.userEnvironment) {
      for (const [key, value] of Object.entries(options.userEnvironment)) {
        env[key] = value;
      }
    }
    if (options.githubPat) {
      env.GH_TOKEN = options.githubPat;
    }
  }

  if (options.binDir) {
    const pathSep = options.os === 'win32' ? ';' : ':';
    const currentPath =
      options.os === 'win32' ? (env.Path ?? env.PATH ?? '') : (env.PATH ?? '');
    env.PATH = currentPath
      ? `${options.binDir}${pathSep}${currentPath}`
      : options.binDir;
  }

  if (options.envOverride) {
    for (const [key, value] of Object.entries(options.envOverride)) {
      env[key] = value;
    }
  }

  const noProxy = appendLoopbackNoProxy(env.NO_PROXY ?? env.no_proxy);
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;

  // Last, so no inherited, user or override value turns off a local-only or
  // self-host opt-out.
  return applyDaemonGuardedChildEnv(
    env,
    options.egressPolicy ?? createDaemonEgressPolicy(),
  );
}

async function isAccessibleDirectory(dir: string): Promise<boolean> {
  try {
    const entry = await stat(dir);
    if (!entry.isDirectory()) return false;
    await access(dir, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Composes core-daemon's Home and Worktree provider environment discovery
 * ports (`core.workspace.homeEnvironment.discover` and
 * `core.workspace.worktreeEnvironment.discover`, CAN-9912).
 *
 * Uses only core-daemon owned state and services (W5 manifests/worktrees,
 * preferences, collections, plugins-cache, chat-plugins, feature flags,
 * user-environment vault, github-pat vault, Ollama, Codex admin client, and
 * Claude Agent SDK). Zero `@canopy/desktop-shared` imports.
 */
export function createDaemonHomeEnvironmentDiscoveryPorts(
  options: DaemonHomeEnvironmentDiscoveryOptions,
): CoreWorkspaceHomeEnvironmentRuntimePorts {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();
  const bundledSkillsDir = resolveDaemonBundledSkillsDir({
    ...(options.brandId !== undefined ? { brandId: options.brandId } : {}),
    env: options.environment,
  });

  const readPreferences = async (): Promise<PreferencesData | undefined> => {
    const read = await options.preferences?.()?.readTyped();
    if (!read || read.authority === 'unreadable') return undefined;
    return read.preferences;
  };

  const readWorkspaceDocument = async (
    workspaceId: string,
  ): Promise<Record<string, unknown> | null> => {
    const manifest = await manifests.read(workspaceId);
    if (manifest.authority !== 'ok' || !isRecord(manifest.document)) {
      return null;
    }
    return manifest.document;
  };

  const guardBotEntry = async (workspaceId: string): Promise<void> => {
    if (!isCustomBotProject(workspaceId)) return;
    const bots = options.bots?.();
    if (!bots) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Bots are unavailable.',
        retry: { kind: 'never' },
      });
    }
    if (!bots.gate.isEnabled()) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Bots are disabled.',
        retry: { kind: 'never' },
      });
    }
    const botId = botIdForProjectId(workspaceId);
    await bots.core.store.loadForRead();
    const bot = botId
      ? bots.core.store.snapshot().find((entry) => entry.botId === botId)
      : undefined;
    if (!bot || bot.deletedAt !== null || bot.archive !== undefined) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'This Bot is unavailable.',
        retry: { kind: 'never' },
      });
    }
  };

  /**
   * The worktree's settled row in its list, by the list reader's normalized
   * identity (a version 1 row's derived UUID included). Null when the list
   * is absent or unreadable, the row isn't listed, or it is still being
   * created (`git-pending`): nothing is probed or launched for it.
   */
  const readSettledWorktreeRow = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<WorkspaceWorktreeReadRow | null> => {
    try {
      const list = readWorktreeList(
        await readNodeW5File(
          join(workspacesRoot, workspaceId, 'worktrees.json'),
        ),
        workspaceId,
      );
      if (list.authority !== 'ok') return null;
      const row = list.worktrees.find((item) => item.uuid === worktreeId);
      return row && row.setupPhase !== 'git-pending' ? row : null;
    } catch {
      return null;
    }
  };

  const configuredMembers = (
    document: Record<string, unknown> | null,
  ): ConfiguredMember[] | null => {
    if (!document || !Array.isArray(document.repos)) return null;
    const members: ConfiguredMember[] = [];
    for (const repo of document.repos) {
      if (!isRecord(repo) || typeof repo.id !== 'string') return null;
      members.push({
        id: repo.id,
        repoPath:
          typeof repo.repoPath === 'string' && repo.repoPath.length > 0
            ? repo.repoPath
            : null,
      });
    }
    return members;
  };

  const resolveWorktreeCwd = async (
    workspaceId: string,
    worktreeId: string,
    repoId?: string,
  ): Promise<string | null> => {
    const manifest = await manifests.read(workspaceId);
    const normalized =
      options.normalizer.normalizeWorkspaceConfig(manifest).config;
    if (normalized.type === 'cowork') {
      return (
        normalized.externalPath || join(workspacesRoot, workspaceId, 'home')
      );
    }
    const document =
      manifest.authority === 'ok' && isRecord(manifest.document)
        ? manifest.document
        : null;
    const row = await readSettledWorktreeRow(workspaceId, worktreeId);
    if (!row) return null;
    const worktreeRoot = join(
      workspacesRoot,
      workspaceId,
      worktreeCheckoutRootOfManifest(document),
      worktreeCheckoutNameOfRow(row),
    );
    if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID) {
      return worktreeRoot;
    }
    if (normalized.type !== 'multi-repo') return null;
    // A member's folder under `repos/`, as every reader takes it: the
    // checkout its create recorded (an alias shares its owner's), else its
    // own folder. An unknown member has no checkout here.
    const configured = configuredMembers(document);
    if (!configured?.some((member) => member.id === repoId)) return null;
    const dirName = await presentMemberCheckoutDirName(
      configured,
      repoId,
      readRecordedCheckouts(row.creation),
      (name) => isAccessibleDirectory(join(worktreeRoot, 'repos', name)),
    );
    return join(worktreeRoot, 'repos', dirName);
  };

  /**
   * Whether the target is still one discovery may run in: a Cowork home (it
   * has no list row), or a settled, listed code worktree. Unreadable reads
   * refuse.
   */
  const isTargetListed = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<boolean> => {
    try {
      const manifest = await manifests.read(workspaceId);
      if (
        options.normalizer.normalizeWorkspaceConfig(manifest).config.type ===
        'cowork'
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return (await readSettledWorktreeRow(workspaceId, worktreeId)) !== null;
  };

  const isWorktreeAvailable = async (
    workspaceId: string,
    worktreeId: string,
    cwd: string,
  ): Promise<boolean> =>
    (await isTargetListed(workspaceId, worktreeId)) &&
    isAccessibleDirectory(cwd);

  /**
   * Cancels a running discovery once a W5 commit leaves its worktree no
   * longer a settled row. One recheck runs at a time; commits that land
   * during it run one more.
   */
  const subscribeWorktreeRemoval = (
    workspaceId: string,
    worktreeId: string,
    onRemove: () => void,
  ): (() => void) => {
    const commits = options.w5Commits?.();
    if (!commits) return () => undefined;
    let ended = false;
    let running = false;
    let again = false;
    const recheck = (): void => {
      if (ended) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      void isTargetListed(workspaceId, worktreeId).then((listed) => {
        running = false;
        if (ended) return;
        if (!listed) {
          ended = true;
          onRemove();
          return;
        }
        if (again) {
          again = false;
          recheck();
        }
      });
    };
    const stop = commits.observe(recheck);
    return () => {
      ended = true;
      stop();
    };
  };

  const unavailableSelections = (cause?: unknown): CanopyOperationError =>
    new CanopyOperationError(
      {
        kind: 'unavailable',
        message:
          "Couldn't read this chat's plugin selections. Try again in a moment.",
        retry: { kind: 'same_request', delayMs: 1_000 },
      },
      cause === undefined ? undefined : { cause },
    );

  /**
   * The chat's effective selections by the layers its turn reads, expanded
   * through its enabled Collections; a disabled Collection is never
   * expanded, and disabled skills and plugins are dropped after. Any layer
   * or policy that can't be read refuses the discovery.
   */
  const expandEffectiveSelections = async (
    request: HomeProviderDiscoveryRequest,
  ): Promise<{
    readonly pluginRefs: readonly {
      readonly marketplaceId: string;
      readonly pluginName: string;
    }[];
    readonly skillRefs: readonly {
      readonly sourceId: string;
      readonly skillName: string;
    }[];
    /** CAN-9909: the selected standalone MCP servers, direct and by Collection. */
    readonly mcpServerRefs: readonly SelectedMcpServerRef[];
  }> => {
    const resolveSelections = options.discoverySelections?.();
    if (!resolveSelections) {
      // The catalog selection layers aren't composed on this daemon.
      throw new CanopyOperationError({
        kind: 'unavailable',
        message:
          "Plugin selections aren't available yet. Try again in a moment.",
        retry: { kind: 'same_request', delayMs: 1_000 },
      });
    }
    let effective: ChatTabPluginSelections;
    try {
      effective = await resolveSelections({
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
        mode: request.selectionMode,
        local: request.pluginSelections,
      });
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw unavailableSelections(error);
    }
    let disabledPolicy: DiscoveryDisabledPolicy | undefined;
    if (options.readDisabledPolicy) {
      try {
        disabledPolicy = await options.readDisabledPolicy();
      } catch (error) {
        throw unavailableSelections(error);
      }
    }

    const skills = new Map<string, { sourceId: string; skillName: string }>(
      effective.skillRefs.map((ref) => [skillKey(ref), ref]),
    );
    const plugins = new Map<
      string,
      { marketplaceId: string; pluginName: string }
    >(effective.pluginRefs.map((ref) => [pluginKey(ref), ref]));
    const mcpServers = new Map<string, SelectedMcpServerRef>(
      (effective.mcpServerRefs ?? []).map(({ serverId, configId }) => [
        `${serverId}\0${configId}`,
        { serverId, configId },
      ]),
    );

    for (const collectionId of effective.collectionIds) {
      if (disabledPolicy?.isDisabled({ kind: 'collection', collectionId })) {
        continue;
      }
      const col = options.readCollection
        ? await options.readCollection(collectionId).catch(() => null)
        : null;
      if (!col) continue;
      for (const ref of col.skillRefs ?? []) {
        const k = skillKey(ref);
        if (!skills.has(k)) skills.set(k, ref);
      }
      for (const ref of col.pluginRefs ?? []) {
        const k = pluginKey(ref);
        if (!plugins.has(k)) plugins.set(k, ref);
      }
      for (const { serverId, configId } of col.mcpServerRefs ?? []) {
        const k = `${serverId}\0${configId}`;
        if (!mcpServers.has(k)) mcpServers.set(k, { serverId, configId });
      }
    }

    const filteredPlugins = Array.from(plugins.values()).filter(
      (ref) =>
        !disabledPolicy?.isDisabled({
          kind: 'plugin',
          marketplaceId: ref.marketplaceId,
          pluginName: ref.pluginName,
        }),
    );
    const filteredSkills = Array.from(skills.values()).filter(
      (ref) =>
        !disabledPolicy?.isDisabled({
          kind: 'skill',
          sourceId: ref.sourceId,
          skillName: ref.skillName,
        }),
    );
    return {
      pluginRefs: filteredPlugins,
      skillRefs: filteredSkills,
      mcpServerRefs: Array.from(mcpServers.values()),
    };
  };

  const resolveSkillDir = (ref: {
    readonly sourceId: string;
    readonly skillName: string;
  }): string | null =>
    resolveSkillDirForRef(
      options.dataRoot,
      bundledSkillsDir,
      options.os,
      ref,
      options.brandId,
    )?.dir ?? null;

  const resolveDiscoveryPluginsForClaude = async (
    request: HomeProviderDiscoveryRequest,
  ): Promise<ClaudeLaunchPlugin[]> => {
    const { pluginRefs, skillRefs } = await expandEffectiveSelections(request);
    const sdkPlugins: ClaudeLaunchPlugin[] = [];
    if (pluginRefs.length > 0) {
      const cacheRead = await readDaemonPluginsCache(options.dataRoot).catch(
        () => null,
      );
      const marketplaces =
        cacheRead?.state === 'valid' ? cacheRead.cache.marketplaces : [];
      for (const ref of pluginRefs) {
        const marketplace = marketplaces.find(
          (item) => item.id === ref.marketplaceId,
        );
        const plugin = marketplace?.plugins.find(
          (item) => item.name === ref.pluginName,
        );
        if (!plugin) continue;
        const marketplaceRoot =
          typeof marketplace?.installLocation === 'string' &&
          marketplace.installLocation.length > 0
            ? marketplace.installLocation
            : undefined;
        const facets = isRecord(plugin.facets) ? plugin.facets : undefined;
        const candidatePath =
          (await resolveCachedPluginFacetPath(
            facets?.claude,
            marketplaceRoot,
          )) ?? (await resolveCachedPluginFacetPath(plugin, marketplaceRoot));
        if (!candidatePath) {
          continue;
        }
        sdkPlugins.push({
          type: 'local',
          path: candidatePath,
          pluginId: `${ref.pluginName}@${ref.marketplaceId}`,
        });
      }
    }

    if (skillRefs.length > 0) {
      const store = options.chatPluginStore?.();
      const chatSkills: {
        name: string;
        description: string;
        sourceDir: string;
      }[] = [];
      for (const ref of skillRefs) {
        const dir = resolveSkillDir(ref);
        if (!dir) continue;
        const skillMd = join(dir, 'SKILL.md');
        if (!existsSync(skillMd)) continue;
        const content = await readFile(skillMd, 'utf8').catch(() => '');
        const fm = parseSimpleSkillFrontmatter(content);
        chatSkills.push({
          name: ref.skillName,
          description: fm.description ?? '',
          sourceDir: dir,
        });
      }
      if (store && chatSkills.length > 0) {
        try {
          const materialized = await store.materializeSkillDir({
            projectId: request.workspaceId,
            worktreeKey: worktreeStorageKey(
              request.workspaceId,
              request.worktreeId,
            ),
            chatId: request.chatId,
            skills: chatSkills.map(({ name, sourceDir }) => ({
              name,
              sourceDir,
            })),
          });
          if (materialized.pluginDir && existsSync(materialized.pluginDir)) {
            sdkPlugins.push({
              type: 'local',
              path: materialized.pluginDir,
            });
          }
        } catch {
          // Best-effort: discovery proceeds without materialized skill plugin.
        }
      }
    }

    return sdkPlugins;
  };

  const resolveSelectedCodexCommands = async (
    request: HomeProviderDiscoveryRequest,
    preferences: PreferencesData | undefined,
  ): Promise<CoreWorkspaceHomeEnvironmentSlashCommand[]> => {
    const { pluginRefs, skillRefs } = await expandEffectiveSelections(request);
    const commands = new Map<
      string,
      CoreWorkspaceHomeEnvironmentSlashCommand
    >();
    const codexCompatDisabled = new Set(
      preferences?.codexCompatDisabledPlugins ?? [],
    );

    if (pluginRefs.length > 0) {
      const cacheRead = await readDaemonPluginsCache(options.dataRoot).catch(
        () => null,
      );
      const marketplaces =
        cacheRead?.state === 'valid' ? cacheRead.cache.marketplaces : [];
      for (const ref of pluginRefs) {
        const marketplace = marketplaces.find(
          (item) => item.id === ref.marketplaceId,
        );
        const plugin = marketplace?.plugins.find(
          (item) => item.name === ref.pluginName,
        );
        if (!plugin) continue;
        const compatDisabled =
          plugin.codexCompatDisabled === true ||
          codexCompatDisabled.has(
            `${ref.marketplaceId}/${ref.pluginName.toLowerCase()}`,
          ) ||
          codexCompatDisabled.has(`${ref.marketplaceId}:${ref.pluginName}`);
        const marketplaceRoot =
          typeof marketplace?.installLocation === 'string' &&
          marketplace.installLocation.length > 0
            ? marketplace.installLocation
            : undefined;
        const facets = isRecord(plugin.facets) ? plugin.facets : undefined;
        const rootPath =
          (await resolveCachedPluginFacetPath(
            facets?.codex,
            marketplaceRoot,
          )) ??
          (!compatDisabled
            ? await resolveCachedPluginFacetPath(
                facets?.codexCompatibility,
                marketplaceRoot,
              )
            : null);
        if (rootPath) {
          const rootSkills = await readSelectedCodexRootSkills(rootPath).catch(
            () => [],
          );
          for (const command of rootSkills) {
            commands.set(command.name, command);
          }
        }
      }
    }

    // Standalone selected skills load under Codex's generated aggregate
    // root, by the names it generates (sanitized, collisions numbered), so
    // each row names what the session can invoke.
    const generatedNames = codexAggregateSkillInvocationNamesForRefs(
      options.dataRoot,
      bundledSkillsDir,
      options.os,
      skillRefs,
      options.brandId,
    );
    for (const ref of skillRefs) {
      const generatedName = generatedNames.get(skillKey(ref));
      const dir = resolveSkillDir(ref);
      if (!dir || generatedName === undefined) continue;
      try {
        const skillMd = join(dir, 'SKILL.md');
        const skillStat = await lstat(skillMd);
        if (!skillStat.isFile() || skillStat.isSymbolicLink()) continue;
        const fm = parseSimpleSkillFrontmatter(await readFile(skillMd, 'utf8'));
        if (fm.userInvocable === false) continue;
        const name = `${BUILTIN_APP_PLUGIN_NAME}:${generatedName}`;
        commands.set(name, {
          name,
          description: fm.description ?? '',
          displayName: `$${name}`,
          insertText: `$${name} `,
        });
      } catch {
        // Malformed skill must not hide other capabilities.
      }
    }

    return Array.from(commands.values());
  };

  const discoverWithClaude = async (
    request: HomeProviderDiscoveryRequest,
    preferences: PreferencesData | undefined,
  ): Promise<CoreWorkspaceHomeEnvironmentDiscovery | null> => {
    const abortController = new AbortController();
    const onParentAbort = (): void => {
      abortController.abort(request.signal.reason);
    };
    if (request.signal.aborted) {
      abortController.abort(request.signal.reason);
      return null;
    }
    request.signal.addEventListener('abort', onParentAbort, { once: true });
    // The listener spans preparation and the query: an early refusal or a
    // failed preparation must not leave it on the request signal.
    try {
      return await (async (): Promise<CoreWorkspaceHomeEnvironmentDiscovery | null> => {
        let ollamaEnvOverride: Record<string, string> | undefined;
        if (request.providerType === 'ollama') {
          const ollama = options.ollama?.();
          if (!ollama) {
            request.signal.removeEventListener('abort', onParentAbort);
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Ollama is unavailable on this daemon.',
              retry: { kind: 'never' },
            });
          }
          // The desktop prepared the server under its reserved port; this only
          // confirms its API under the request's cancellation and environment.
          const { port } = await ollama.prepareForClaudeDiscovery(
            request.context,
          );
          ollamaEnvOverride = {
            ANTHROPIC_AUTH_TOKEN: 'ollama',
            ANTHROPIC_API_KEY: '',
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(port)}`,
          };
        }

        let userEnvironment: Record<string, string> | undefined;
        let githubPat: string | null = null;
        if (!request.safeProjectDiscovery) {
          const injector = options.userEnvironmentInjector?.();
          if (injector) {
            try {
              await injector.prime(abortController.signal);
              userEnvironment = injector.inject({
                runtime: 'agent',
                workspaceId: request.workspaceId,
              });
            } catch {
              // Best-effort spawn: vault unavailable or priming yields empty user env.
            }
          }
          const patAuthority = options.githubPatAuthority?.();
          if (patAuthority) {
            try {
              const resolved = await patAuthority.resolve('execution-secret');
              if (resolved.kind === 'available') {
                try {
                  githubPat = Buffer.from(resolved.material).toString('utf8');
                } finally {
                  resolved.material.fill(0);
                }
              }
            } catch {
              // Best-effort spawn: omit GH_TOKEN when unavailable.
            }
          }
        }

        const binaries = options.testing?.resolveBinaries
          ? options.testing.resolveBinaries()
          : await resolveDaemonDiscoveryBinaries({
              os: options.os,
              arch: options.arch ?? process.arch,
              environment: options.environment,
              ...(options.brandId !== undefined && {
                brandId: options.brandId,
              }),
            });

        const childEnv = buildClaudeDiscoveryEnvironment({
          baseEnv: options.environment,
          os: options.os,
          binDir: dirname(binaries.claudeBinaryPath),
          safeProjectDiscovery: request.safeProjectDiscovery,
          userEnvironment,
          githubPat,
          envOverride: ollamaEnvOverride,
          egressPolicy: options.egressPolicy,
        });

        const sdkPlugins = await resolveDiscoveryPluginsForClaude(request);
        const settingSources: ClaudeDiscoverySettingSource[] =
          request.safeProjectDiscovery
            ? ['user']
            : ['user', 'project', 'local'];
        const localMemoryEnabled = preferences?.localMemoryEnabled !== false;
        const claudeDiscovery = await loadClaudeDiscoveryWorker();
        const nativeMemoryOptions =
          claudeDiscovery.getClaudeNativeMemoryOptions(localMemoryEnabled);

        // Evaluate Claude Mod admission when the feature flag is enabled.
        let queryPlugins: { type: 'local'; path: string }[] = sdkPlugins.map(
          (plugin) => ({ type: plugin.type, path: plugin.path }),
        );
        let admissionSettings: Record<string, unknown> | undefined;
        let skippedMods: CoreWorkspaceHomeEnvironmentSkippedMod[] = [];

        const modAdmissionEnabled =
          options.featureFlagEnabled?.(
            CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
          ) === true;

        if (modAdmissionEnabled) {
          const claudeConfigDir = effectiveClaudeConfigDir(
            childEnv.CLAUDE_CONFIG_DIR,
            request.cwd,
            childEnv.HOME ?? homedir(),
          );
          const gitRoot = request.safeProjectDiscovery
            ? undefined
            : (findClaudeProjectGitRoot(request.cwd) ?? undefined);
          const projectPaths =
            gitRoot && gitRoot !== request.cwd
              ? [request.cwd, gitRoot]
              : [request.cwd];
          const ambientPlugins = listClaudeAutoLoadedPlugins({
            claudeConfigDir,
            projectPaths,
            settingSources,
          });
          const selectedInputs: ClaudeModPluginInput[] = sdkPlugins.map(
            (plugin, index) => {
              if (plugin.pluginId && isClaudeModPluginId(plugin.pluginId)) {
                return { pluginId: plugin.pluginId, installPath: plugin.path };
              }
              const inspection = inspectClaudePluginHooks(plugin.path);
              const manifestName =
                inspection.success &&
                typeof inspection.manifest?.name === 'string'
                  ? inspection.manifest.name
                  : undefined;
              const safeName =
                manifestName && /^[^@\s/\\]+$/.test(manifestName)
                  ? manifestName
                  : `local-${String(index + 1)}`;
              return {
                pluginId: `${safeName}@inline`,
                installPath: plugin.path,
              };
            },
          );
          const decision = evaluateClaudeModAdmission({
            enabled: true,
            claudeConfigDir,
            modsDisabled: preferences?.claudeModsDisabled === true,
            authority: preferences !== undefined ? 'ok' : 'unreadable',
            admissions: preferences?.claudeModAdmissions ?? [],
            ambientPlugins,
            selectedPlugins: selectedInputs,
          });
          if (decision.settings) {
            admissionSettings = mergeClaudeModAdmissionSettings(
              nativeMemoryOptions.settings ?? {},
              decision.settings,
            );
          }
          const stripSet = new Set(
            decision.stripSelectedPlugins.map(
              (item) => `${item.pluginId}\0${item.installPath ?? ''}`,
            ),
          );
          const nextPlugins: { type: 'local'; path: string }[] = [];
          const extraSkipped: CoreWorkspaceHomeEnvironmentSkippedMod[] = [];
          for (let idx = 0; idx < sdkPlugins.length; idx += 1) {
            const plugin = sdkPlugins[idx];
            const input = selectedInputs[idx];
            const needsStrip =
              input !== undefined &&
              stripSet.has(`${input.pluginId}\0${input.installPath ?? ''}`);
            if (!needsStrip) {
              nextPlugins.push({ type: plugin.type, path: plugin.path });
              continue;
            }
            try {
              const projectionRoot = join(
                options.dataRoot,
                'chat-plugins',
                'claude-mod-admission-projections',
              );
              await mkdir(projectionRoot, { recursive: true, mode: 0o700 });
              const projected = projectClaudePluginForLaunch({
                sourcePluginPath: plugin.path,
                projectionRootDir: projectionRoot,
                removeModules: true,
                removeMcpServers: false,
              });
              if (projected.ok) {
                nextPlugins.push({ type: 'local', path: projected.path });
              } else {
                extraSkipped.push({
                  pluginId: input.pluginId,
                  reason: 'projection-failed',
                });
              }
            } catch {
              extraSkipped.push({
                pluginId: input.pluginId,
                reason: 'projection-failed',
              });
            }
          }
          queryPlugins = nextPlugins;
          skippedMods = [
            ...decision.skippedMods
              .filter((mod) => mod.source === 'selected')
              .map((mod) => ({ pluginId: mod.pluginId, reason: mod.reason })),
            ...extraSkipped,
          ];
        }

        // The CLI applies a settings file's `env` over its process
        // environment, so a user or project file could undo the opt-outs.
        // Flag settings outrank those files. Empty in a default build.
        const optOuts = applyDaemonGuardedChildEnv<Record<string, string>>(
          {},
          options.egressPolicy ?? createDaemonEgressPolicy(),
        );
        if (Object.keys(optOuts).length > 0) {
          const base: Record<string, unknown> = {
            ...(admissionSettings ?? nativeMemoryOptions.settings),
          };
          admissionSettings = {
            ...base,
            env: { ...(isRecord(base.env) ? base.env : {}), ...optOuts },
          };
        }

        if (abortController.signal.aborted || !(await request.canDiscover())) {
          request.signal.removeEventListener('abort', onParentAbort);
          return null;
        }

        const stderrTail: string[] = [];
        const timeoutMs = options.testing?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

        const queryResult = claudeDiscovery.startClaudeDiscoveryQuery({
          cwd: request.cwd,
          abortController,
          claudeBinaryPath: binaries.claudeBinaryPath,
          ripgrepBinaryPath: binaries.ripgrepBinaryPath,
          env: childEnv,
          settingSources,
          strictEmptyMcpConfig: request.strictEmptyMcpConfig,
          plugins: queryPlugins,
          localMemoryEnabled,
          ...(admissionSettings ? { admissionSettings } : {}),
          onStderr: (data: string): void => {
            stderrTail.push(data);
            if (stderrTail.length > DISCOVERY_STDERR_TAIL_LINES) {
              stderrTail.shift();
            }
          },
          ...(options.testing?.claudeQuery
            ? { queryOverride: options.testing.claudeQuery }
            : {}),
        });

        let timerId: ReturnType<typeof setTimeout> | undefined;
        const pending = new Set(['commands', 'MCP servers']);
        const settle = <T>(label: string, promise: Promise<T>): Promise<T> =>
          promise.finally(() => pending.delete(label));
        try {
          const timeout = new Promise<never>((_, reject) => {
            timerId = setTimeout(() => {
              const output = stderrTail.join('').trim().slice(-1000);
              const error = new Error(
                `Discovery timed out after ${String(timeoutMs)} ms waiting for ${
                  Array.from(pending).join(' and ') || 'project commands'
                } (${String(queryPlugins.length)} plugins)${
                  output ? `. Last CLI output: ${output}` : ''
                }`,
              );
              abortController.abort(error);
              reject(error);
            }, timeoutMs);
            timerId.unref?.();
          });

          const [slashCommands, mcpServers, projectSlashCommands] =
            await Promise.race([
              Promise.all([
                settle('commands', queryResult.supportedCommands()),
                settle('MCP servers', queryResult.mcpServerStatus()),
                request.safeProjectDiscovery
                  ? discoverProjectSlashCommands(
                      request.cwd,
                      abortController.signal,
                    )
                  : Promise.resolve([]),
              ]),
              timeout,
            ]);

          if (!(await request.canDiscover())) return null;

          const mergedSlashCommands = new Map<
            string,
            CoreWorkspaceHomeEnvironmentSlashCommand
          >();
          for (const command of slashCommands) {
            mergedSlashCommands.set(command.name, {
              name: command.name,
              description: command.description,
              argumentHint: command.argumentHint ?? '',
            });
          }
          for (const command of projectSlashCommands) {
            if (!mergedSlashCommands.has(command.name)) {
              mergedSlashCommands.set(command.name, command);
            }
          }

          const mappedMcpServers: CoreWorkspaceHomeEnvironmentMcpServerStatus[] =
            mcpServers.map((srv) => ({
              name: srv.name,
              status: srv.status,
              ...(srv.serverInfo ? { serverInfo: srv.serverInfo } : {}),
              ...(srv.error ? { error: srv.error } : {}),
              ...(srv.scope ? { scope: srv.scope } : {}),
              ...(srv.tools
                ? {
                    tools: srv.tools.map((tool) => ({
                      name: tool.name,
                      ...(tool.description
                        ? { description: tool.description }
                        : {}),
                    })),
                  }
                : {}),
            }));

          return {
            slashCommands: Array.from(mergedSlashCommands.values()),
            mcpServers: mappedMcpServers,
            discoveredAt: new Date().toISOString(),
            providerType: request.providerType,
            ...(skippedMods.length > 0 ? { skippedMods } : {}),
          };
        } finally {
          if (timerId !== undefined) clearTimeout(timerId);
          request.signal.removeEventListener('abort', onParentAbort);
          void queryResult.interrupt().catch(() => {});
          abortController.abort();
        }
      })();
    } finally {
      request.signal.removeEventListener('abort', onParentAbort);
      abortController.abort();
    }
  };

  const discoverWithCodex = async (
    request: HomeProviderDiscoveryRequest,
    preferences: PreferencesData | undefined,
  ): Promise<CoreWorkspaceHomeEnvironmentDiscovery | null> => {
    const selectedCommands = await resolveSelectedCodexCommands(
      request,
      preferences,
    );
    const launcher = options.codexLauncher?.();
    if (!launcher) {
      if (selectedCommands.length > 0) {
        return {
          slashCommands: selectedCommands,
          mcpServers: [],
          discoveredAt: new Date().toISOString(),
          providerType: 'codex',
        };
      }
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Codex CLI is unavailable on this daemon.',
        retry: { kind: 'never' },
      });
    }

    const codexClient = createCodexAdminClient({
      launch: launcher,
      clientInfo: { name: 'canopy-core-daemon', version: '1' },
      timeoutMs: options.testing?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      // The empty MCP config goes ahead of the shared-marketplace guard, so
      // the guard stays the app-server's last args (CAN-10040).
      sharedMarketplaceGuardArgs: async () => [
        ...(request.strictEmptyMcpConfig ? EMPTY_MCP_CONFIG_ARGS : []),
        ...(await sharedMarketplaceGuardArgs({
          environment: options.environment,
          os: options.os,
          dataDir: () => options.dataRoot,
        })),
      ],
    });

    let globalSlashCommands: CoreWorkspaceHomeEnvironmentSlashCommand[];
    try {
      const response = await codexClient.request(
        'skills/list',
        { cwds: [request.cwd], forceReload: true },
        { signal: request.signal },
      );
      const parsed = parseCodexSkillsListPayload(response);
      if (!parsed) {
        throw new Error('Codex app-server returned an invalid skills payload');
      }
      globalSlashCommands = parsed;
    } catch (error) {
      if (selectedCommands.length === 0 || request.signal.aborted) {
        throw error;
      }
      globalSlashCommands = [];
    }

    if (!(await request.canDiscover())) return null;

    const merged = new Map<string, CoreWorkspaceHomeEnvironmentSlashCommand>();
    for (const command of globalSlashCommands) {
      merged.set(command.name, command);
    }
    for (const command of selectedCommands) {
      merged.set(command.name, command);
    }
    return {
      slashCommands: Array.from(merged.values()),
      mcpServers: [],
      discoveredAt: new Date().toISOString(),
      providerType: 'codex',
    };
  };

  const discoverProvider = async (
    request: HomeProviderDiscoveryRequest,
  ): Promise<CoreWorkspaceHomeEnvironmentDiscovery | null> => {
    if (options.testing?.discoverProvider) {
      return options.testing.discoverProvider(request);
    }
    if (!(await request.canDiscover())) return null;
    const preferences = await readPreferences();
    const discovery =
      request.providerType === 'codex'
        ? await discoverWithCodex(request, preferences)
        : await discoverWithClaude(request, preferences);
    // CAN-9909: the advisor's selected standalone MCP servers fail closed.
    if (!discovery || !isAdvisorDiscoveryScope(request.workspaceId))
      return discovery;
    const { mcpServerRefs } = await expandEffectiveSelections(request);
    return withSelectedMcpServersUnavailable(
      discovery,
      mcpServerRefs,
      options.dataRoot,
    );
  };

  return {
    guardBotEntry,
    // The App Advisor instructions store is the home's single writer; the
    // handler admitted the desktop peer first, and the scaffold stops once
    // that request ends. No caller is minted for it.
    ensureAppAdvisorHomeScaffold: async (context) => {
      const scaffold = options.scaffoldAppAdvisorHome;
      if (!scaffold) {
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'The App Advisor workspace is unavailable on this daemon.',
          retry: { kind: 'never' },
        });
      }
      await scaffold(() => {
        context.signal.throwIfAborted();
      });
    },
    resolveBotWorktreeCwd: async (workspaceId) => {
      const folder =
        workspaceId === APP_ADVISOR_PROJECT_ID ? 'app-advisor' : workspaceId;
      const cwd = join(options.dataRoot, 'app-workspaces', folder, 'home');
      if (isCustomBotProject(workspaceId)) {
        // The Bot's link-free home, and the folder contained in it.
        const bots = options.bots?.();
        if (!bots) return null;
        try {
          await bots.core.home.guardCustomBotProjectEntry(workspaceId, [cwd]);
        } catch (cause) {
          throw new CanopyOperationError(
            {
              kind: 'failed_precondition',
              message: 'This Bot is unavailable.',
              retry: { kind: 'never' },
            },
            { cause },
          );
        }
      }
      return cwd;
    },
    resolveWorktreeCwd,
    isWorktreeAvailable,
    subscribeWorktreeRemoval,
    checkWorkingDirectory: isAccessibleDirectory,
    computeDefaultsRevision: async (workspaceId, signal) => {
      signal.throwIfAborted();
      const [preferences, doc, policyRaw] = await Promise.all([
        readPreferences(),
        readWorkspaceDocument(workspaceId),
        readFile(
          join(options.dataRoot, 'installed-item-policy.json'),
          'utf8',
        ).catch(() => null),
      ]);
      // The installed-item policy discovery applies (preferences side).
      const prefs: Record<string, unknown> = isRecord(preferences)
        ? preferences
        : {};
      const payload = JSON.stringify({
        disabledInstalledItems: prefs.disabledInstalledItems ?? null,
        parkedCodexPlugins: prefs.parkedCodexPlugins ?? null,
        pendingUninstalls: prefs.pendingInstalledItemUninstalls ?? null,
        global: preferences?.globalPluginSelections ?? null,
        project: doc?.defaultPluginSelections ?? null,
        projectTombstones: doc?.disabledGlobalPluginSelections ?? null,
        modAdmissions: preferences?.claudeModAdmissions ?? null,
        modsDisabled: preferences?.claudeModsDisabled ?? null,
        codexCompatDisabled: preferences?.codexCompatDisabledPlugins ?? null,
        installedItemPolicy: policyRaw,
      });
      return createHash('sha256').update(payload).digest('hex').slice(0, 16);
    },
    discoverProvider,
  };
}
