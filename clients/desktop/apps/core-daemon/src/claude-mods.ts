import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { listWorktreeRepositories } from '@canopy/core-runtime/node/worktree/worktree-repositories';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreCatalogClaudeModsModule,
  type ClaudeModCatalogMarketplaceEntry,
  type ClaudeModInstalledPathsLookup,
  type CoreCatalogClaudeModsHost,
} from '@canopy/core-runtime/node/catalog/claude-mods-handlers';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { isPathInside } from '@canopy/core-runtime/node/path-safety';
import { worktreeCheckoutName } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { claudeMarketplaceNames } from '@canopy/execution-engine/lib/claude-marketplace-names';
import {
  claudePluginAdmissionDigest,
  effectiveClaudeConfigDir,
  evaluateClaudeModAdmission,
  findClaudeProjectGitRoot,
  inspectClaudePluginHooks,
  inspectClaudePluginWithEntry,
  listClaudeAutoLoadedPlugins,
  listClaudeSessionMods,
  parseClaudeJsonFile,
  readClaudeMarketplaceEntryHooks,
  type ClaudeModAdmissionInput,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import {
  isUsablePluginCopyAsync,
  matchPluginSources,
} from '@canopy/execution-engine/node/plugins/plugin-copy';
import type { PluginCopyProvenance } from '@canopy/protocol/plugins';
import {
  CORE_CATALOG_CLAUDE_MODS_GRANTS,
  CORE_CATALOG_CLAUDE_MODS_OPERATIONS,
  type CatalogClaudeModsChatContext,
  type CatalogPluginsCache,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
  isCustomBotProject,
} from '@canopy/protocol/chat-targets';
import { isClaudeModPluginId } from '@canopy/protocol/claude-mods/admission';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { DaemonBotsCoreBundle } from './bots';
import type { DaemonPreferenceDocument } from './preferences';

export const CORE_CATALOG_CLAUDE_MODS_CALLER_GRANTS = [
  CORE_CATALOG_CLAUDE_MODS_GRANTS.read,
  CORE_CATALOG_CLAUDE_MODS_GRANTS.write,
] as const;

export { CORE_CATALOG_CLAUDE_MODS_OPERATIONS };

const COWORK_MIGRATION_MAP_FILE = 'cowork-migration-map.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

export async function hashClaudeConfigDirPath(
  configDir: string,
  os: NodeJS.Platform = process.platform,
): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(configDir);
  } catch {
    canonical = resolve(configDir);
  }
  const normalized = os === 'win32' ? canonical.toLowerCase() : canonical;
  return createHash('sha256').update(normalized).digest('hex');
}

function claudeInstalledPluginsMap(
  installedFile: unknown,
): Record<string, unknown> | null {
  return isRecord(installedFile) && isRecord(installedFile.plugins)
    ? installedFile.plugins
    : null;
}

function installPathOf(candidate: unknown): string | undefined {
  if (!isRecord(candidate)) return undefined;
  if (typeof candidate.installPath === 'string') return candidate.installPath;
  if (typeof candidate.path === 'string') return candidate.path;
  if (typeof candidate.installLocation === 'string') {
    return candidate.installLocation;
  }
  return undefined;
}

function isPluginInstallRoot(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function readClaudePluginInstallPathsById(
  claudeConfigDir: string,
  pluginId: string,
): ClaudeModInstalledPathsLookup {
  const installedPath = join(
    claudeConfigDir,
    'plugins',
    'installed_plugins.json',
  );
  let parsed: unknown;
  try {
    parsed = parseClaudeJsonFile(readFileSync(installedPath));
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) {
      return { status: 'ok', found: false, installPaths: [] };
    }
    return { status: 'unreadable' };
  }
  const plugins = claudeInstalledPluginsMap(parsed);
  if (!plugins) return { status: 'unreadable' };
  if (!Object.prototype.hasOwnProperty.call(plugins, pluginId)) {
    return { status: 'ok', found: false, installPaths: [] };
  }
  const entry = plugins[pluginId];
  const candidates = Array.isArray(entry) ? entry : [entry];
  const installPaths = new Set<string>();
  for (const candidate of candidates) {
    const installPath = installPathOf(candidate);
    if (installPath !== undefined && isPluginInstallRoot(installPath)) {
      installPaths.add(resolve(installPath));
    }
  }
  return {
    status: 'ok',
    found: true,
    installPaths: Array.from(installPaths),
  };
}

function registeredClaudePluginId(
  pluginId: string,
  marketplaces: readonly ClaudeModCatalogMarketplaceEntry[],
  claudeConfigDir: string,
): string {
  const separator = pluginId.indexOf('@');
  if (separator < 0) return pluginId;
  const marketplace = marketplaces.find(
    (entry) => entry.id === pluginId.slice(separator + 1),
  );
  if (!marketplace) return pluginId;
  const name = pluginId.slice(0, separator);
  for (const spelling of marketplace.claudeMarketplaceNames) {
    const candidate = `${name}@${spelling}`;
    if (!isClaudeModPluginId(candidate)) continue;
    const lookup = readClaudePluginInstallPathsById(claudeConfigDir, candidate);
    if (lookup.status === 'ok' && lookup.found) return candidate;
  }
  return pluginId;
}

type RawMarketplace = CatalogPluginsCache['marketplaces'][number];
type RawPlugin = RawMarketplace['plugins'][number];

function rawClaudeFacet(plugin: RawPlugin): Record<string, unknown> | null {
  if (isRecord(plugin.facets) && isRecord(plugin.facets.claude)) {
    return plugin.facets.claude;
  }
  return null;
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function externalSourceUrlOf(
  record: Record<string, unknown>,
): string | undefined {
  const ext = record.externalSource;
  return isRecord(ext) && typeof ext.url === 'string' && ext.url.length > 0
    ? ext.url
    : undefined;
}

function provenanceOf(
  record: Record<string, unknown>,
): PluginCopyProvenance | undefined {
  const raw = record.provenance;
  if (
    !isRecord(raw) ||
    typeof raw.sourceUrl !== 'string' ||
    typeof raw.installedAt !== 'string'
  ) {
    return undefined;
  }
  return {
    sourceUrl: raw.sourceUrl,
    installedAt: raw.installedAt,
    ...(typeof raw.sourceIdentityComplete === 'boolean'
      ? { sourceIdentityComplete: raw.sourceIdentityComplete }
      : {}),
    ...(typeof raw.commit === 'string' ? { commit: raw.commit } : {}),
    ...(typeof raw.manifestRequired === 'boolean'
      ? { manifestRequired: raw.manifestRequired }
      : {}),
    ...(typeof raw.marketplaceEntryName === 'string'
      ? { marketplaceEntryName: raw.marketplaceEntryName }
      : {}),
    ...(typeof raw.installedName === 'string'
      ? { installedName: raw.installedName }
      : {}),
    ...(typeof raw.reinstalled === 'boolean'
      ? { reinstalled: raw.reinstalled }
      : {}),
    ...(typeof raw.remoteSourceRestricted === 'boolean'
      ? { remoteSourceRestricted: raw.remoteSourceRestricted }
      : {}),
  };
}

async function canKeepBoundPluginCopy(
  provenance: PluginCopyProvenance | undefined,
  externalSourceUrl: string | undefined,
  cachePath: string,
): Promise<boolean> {
  if (await isUsablePluginCopyAsync(cachePath, provenance)) return true;
  if (
    provenance &&
    externalSourceUrl &&
    matchPluginSources(
      provenance.sourceUrl,
      externalSourceUrl,
      provenance.sourceIdentityComplete === true,
    ) === 'different'
  ) {
    return true;
  }
  return false;
}

export async function resolveClaudeCatalogPluginPath(
  marketplace: RawMarketplace,
  plugin: RawPlugin,
): Promise<string | null> {
  const facet = rawClaudeFacet(plugin);
  const marketplaceInstallLocation =
    typeof marketplace.installLocation === 'string'
      ? marketplace.installLocation
      : '';
  const target: Record<string, unknown> = facet ?? plugin;
  const externalSourceUrl = externalSourceUrlOf(target);
  const provenance = provenanceOf(target);
  const cachePath = stringField(target, 'cachePath');

  if (
    cachePath &&
    existsSync(cachePath) &&
    (await canKeepBoundPluginCopy(provenance, externalSourceUrl, cachePath))
  ) {
    return cachePath;
  }

  const installLocation = stringField(target, 'installLocation');
  if (
    !externalSourceUrl &&
    installLocation &&
    existsSync(installLocation) &&
    (await isUsablePluginCopyAsync(installLocation, provenance))
  ) {
    return installLocation;
  }

  const sourcePath = stringField(target, 'sourcePath');
  if (sourcePath && (facet !== null || !externalSourceUrl)) {
    const resolved = isAbsolute(sourcePath)
      ? resolve(sourcePath)
      : marketplaceInstallLocation
        ? resolve(marketplaceInstallLocation, sourcePath)
        : '';
    if (!resolved) return null;
    if (
      !isAbsolute(sourcePath) &&
      !isPathInside(marketplaceInstallLocation, resolved)
    ) {
      return null;
    }
    if (
      existsSync(resolved) &&
      (await isUsablePluginCopyAsync(resolved, provenance))
    ) {
      return resolved;
    }
  }

  return null;
}

function marketplaceNamesOf(marketplace: RawMarketplace): readonly string[] {
  const providerStatus = isRecord(marketplace.providerStatus)
    ? marketplace.providerStatus
    : undefined;
  const claudeStatus =
    providerStatus && isRecord(providerStatus.claude)
      ? providerStatus.claude
      : undefined;
  const marketplaceName =
    claudeStatus && typeof claudeStatus.marketplaceName === 'string'
      ? claudeStatus.marketplaceName
      : undefined;
  return claudeMarketplaceNames({
    id: marketplace.id,
    ...(typeof marketplace.name === 'string' ? { name: marketplace.name } : {}),
    ...(marketplaceName !== undefined
      ? { providerStatus: { claude: { marketplaceName } } }
      : {}),
  });
}

function toCatalogMarketplaceEntry(
  marketplace: RawMarketplace,
): ClaudeModCatalogMarketplaceEntry {
  return {
    id: marketplace.id,
    ...(typeof marketplace.name === 'string' ? { name: marketplace.name } : {}),
    claudeMarketplaceNames: marketplaceNamesOf(marketplace),
    plugins: marketplace.plugins.map((plugin) => {
      const facet = rawClaudeFacet(plugin);
      const claudeFacetName =
        facet && typeof facet.name === 'string' ? facet.name : undefined;
      return {
        name: plugin.name,
        ...(claudeFacetName !== undefined ? { claudeFacetName } : {}),
      };
    }),
  };
}

interface WorkspaceManifestInfo {
  readonly type?: string;
  readonly externalPath?: string;
  readonly sourceRepoPath?: string;
  readonly worktreeCheckoutRoot?: string;
  readonly name?: string;
}

function nameOf({
  label,
  name,
}: Readonly<Record<string, unknown>>): Pick<WorkspaceManifestInfo, 'name'> {
  const shown = [label, name]
    .flatMap((each) => (typeof each === 'string' ? [each.trim()] : []))
    .find((each) => each !== '');
  return shown === undefined ? {} : { name: shown.slice(0, 200) };
}

async function readWorkspaceManifestInfo(
  dataRoot: string,
  workspaceId: string,
): Promise<WorkspaceManifestInfo | null> {
  try {
    const raw = await readFile(
      join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    return {
      ...(typeof parsed.type === 'string' ? { type: parsed.type } : {}),
      ...(typeof parsed.externalPath === 'string'
        ? { externalPath: parsed.externalPath }
        : {}),
      ...(typeof parsed.sourceRepoPath === 'string'
        ? { sourceRepoPath: parsed.sourceRepoPath }
        : {}),
      ...(typeof parsed.worktreeCheckoutRoot === 'string'
        ? { worktreeCheckoutRoot: parsed.worktreeCheckoutRoot }
        : {}),
      ...nameOf(parsed),
    };
  } catch {
    return null;
  }
}

async function resolveCoworkIdFromMap(
  dataRoot: string,
  worktreeId: string,
): Promise<string> {
  try {
    const raw = await readFile(
      join(dataRoot, COWORK_MIGRATION_MAP_FILE),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.version === 1 &&
      isRecord(parsed.idMap) &&
      typeof parsed.idMap[worktreeId] === 'string'
    ) {
      return parsed.idMap[worktreeId];
    }
  } catch {}
  return worktreeId;
}

async function isGitRepoDirectory(directory: string): Promise<boolean> {
  try {
    const gitEntry = await lstat(join(directory, '.git'));
    return gitEntry.isDirectory() || gitEntry.isFile();
  } catch {
    return false;
  }
}

async function resolveDaemonClaudeModsChatScope(
  dataRoot: string,
  context: CatalogClaudeModsChatContext,
  botsBundle?: DaemonBotsCoreBundle,
): Promise<readonly string[] | null> {
  const { projectId, worktreeId, repoId } = context;
  if (!isValidId(projectId) || !isValidId(worktreeId)) return null;
  if (
    repoId !== undefined &&
    repoId !== WORKSPACE_ROOT_REPO_ID &&
    !isValidId(repoId)
  ) {
    return null;
  }

  try {
    if (isCustomBotProject(projectId)) {
      if (!botsBundle) return null;
      await botsBundle.core.home.guardCustomBotProjectEntry(projectId);
    }

    let cwd: string | null = null;
    if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      const coworkId = await resolveCoworkIdFromMap(dataRoot, worktreeId);
      if (!isValidId(coworkId)) return null;
      const manifest = await readWorkspaceManifestInfo(dataRoot, coworkId);
      cwd =
        manifest?.externalPath ??
        join(dataRoot, 'workspaces', coworkId, 'home');
    } else if (isBotProjectId(projectId)) {
      const botId = botIdForProjectId(projectId);
      if (botId === null || botId === APP_ADVISOR_BOT_ID) {
        cwd = join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home');
      } else {
        if (!botsBundle) return null;
        cwd = botsBundle.core.home.customBotHomeDir(botId);
      }
    } else {
      const manifest = await readWorkspaceManifestInfo(dataRoot, projectId);
      if (manifest?.type === 'cowork') {
        cwd =
          manifest.externalPath ??
          join(dataRoot, 'workspaces', projectId, 'home');
      } else {
        const checkoutRoot = worktreeCheckoutRootOfManifest(manifest ?? {});
        const worktreePath = join(
          dataRoot,
          'workspaces',
          projectId,
          checkoutRoot,
          worktreeCheckoutName(projectId, worktreeId),
        );
        if (repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID) {
          const repositories = await listWorktreeRepositories(
            worktreePath,
            {
              multiRepo: manifest?.type === 'multi-repo',
              hasSourceRepo:
                manifest?.type === 'multi-repo' &&
                Boolean(manifest.sourceRepoPath),
            },
            isGitRepoDirectory,
          );
          const matched = repositories.find((entry) => entry.repoId === repoId);
          if (!matched) return null;
          cwd = matched.rootPath;
        } else {
          cwd = worktreePath;
        }
      }
    }

    if (cwd === null || !isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) {
      return null;
    }

    const gitRoot = findClaudeProjectGitRoot(cwd);
    return gitRoot && gitRoot !== resolve(cwd) ? [cwd, gitRoot] : [cwd];
  } catch {
    return null;
  }
}

export interface DaemonClaudeModsModuleOptions {
  readonly runSurfaceCommand?: CoreCatalogClaudeModsHost['runSurfaceCommand'];
  readonly dataRoot: string;
  readonly preferences?: Pick<
    DaemonPreferenceDocument,
    'readClaudeModsPreferences' | 'updateClaudeModsPreferences'
  >;
  readonly botsBundle?: DaemonBotsCoreBundle;
  readonly agentSettings?: CoreCatalogClaudeModsHost['agentSettings'];
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly os?: PlatformOperatingSystem;
  readonly logWarn?: (message: string) => void;
}

export function createDaemonClaudeModsModule(
  options: DaemonClaudeModsModuleOptions,
): RuntimeModule {
  const os = options.os ?? process.platform;
  const environment = options.environment ?? process.env;

  const requirePreferences = (): NonNullable<
    DaemonClaudeModsModuleOptions['preferences']
  > => {
    if (!options.preferences) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Preferences are not composed on this daemon.',
        retry: { kind: 'never' },
      });
    }
    return options.preferences;
  };

  const rawMarketplaces = new WeakMap<
    ClaudeModCatalogMarketplaceEntry,
    RawMarketplace
  >();

  const host: CoreCatalogClaudeModsHost = {
    ...(options.runSurfaceCommand && {
      runSurfaceCommand: options.runSurfaceCommand,
    }),
    readPreferences: () => requirePreferences().readClaudeModsPreferences(),
    updatePreferences: (updater) =>
      requirePreferences().updateClaudeModsPreferences(updater),
    loadMarketplaces: async () => {
      try {
        const read = await readDaemonPluginsCache(options.dataRoot);
        if (read.state === 'legacy') return null;
        const marketplaces =
          read.state === 'valid' ? read.cache.marketplaces : [];
        return marketplaces.map((raw) => {
          const entry = toCatalogMarketplaceEntry(raw);
          rawMarketplaces.set(entry, raw);
          return entry;
        });
      } catch {
        return null;
      }
    },
    resolveChatScope: (context) =>
      resolveDaemonClaudeModsChatScope(
        options.dataRoot,
        context,
        options.botsBundle,
      ),
    ...(options.agentSettings && { agentSettings: options.agentSettings }),
    findProjectServers: async (folder, rules) => {
      const { claudeProjectServersIn } =
        await import('./agent-claude-turn-harness');
      return claudeProjectServersIn(folder, environment, rules);
    },
    mayAskForProjectServers: ({ projectId }) =>
      !isBotProjectId(projectId) &&
      !isCustomBotProject(projectId) &&
      projectId !== PIPELINE_EDITOR_PROJECT_ID,
    projectNameOf: async ({ projectId, worktreeId }) => {
      const id =
        projectId === STANDALONE_CHAT_PROJECT_ID
          ? await resolveCoworkIdFromMap(options.dataRoot, worktreeId)
          : projectId;
      return isValidId(id)
        ? (await readWorkspaceManifestInfo(options.dataRoot, id))?.name
        : undefined;
    },
    resolveClaudeConfigDir: ({ cwd }) =>
      effectiveClaudeConfigDir(
        environment.CLAUDE_CONFIG_DIR,
        cwd ?? homedir(),
        environment.HOME ?? homedir(),
      ),
    hashConfigDir: (configDir) => hashClaudeConfigDirPath(configDir, os),
    registeredClaudePluginId,
    readClaudePluginInstallPathsById,
    resolveCatalogPluginPath: async (marketplace, pluginName) => {
      const raw = rawMarketplaces.get(marketplace);
      if (!raw) return null;
      const plugin = raw.plugins.find((entry) => entry.name === pluginName);
      if (!plugin) return null;
      return resolveClaudeCatalogPluginPath(raw, plugin);
    },
    realpathSync: (targetPath) => realpathSync(targetPath),
    listClaudeAutoLoadedPlugins: (input) =>
      listClaudeAutoLoadedPlugins({
        claudeConfigDir: input.claudeConfigDir,
        settingSources: [...input.settingSources],
        projectPaths: [...input.projectPaths],
      }),
    listClaudeSessionMods: (claudeConfigDir) =>
      listClaudeSessionMods(claudeConfigDir),
    readMarketplaceEntryHooks: (claudeConfigDir, pluginId) =>
      readClaudeMarketplaceEntryHooks(claudeConfigDir, pluginId),
    inspectClaudePluginHooks: (installPath, entryHooks) =>
      inspectClaudePluginWithEntry(installPath, entryHooks),
    computeClaudePluginContentDigest: (installPath, entryHooks) =>
      claudePluginAdmissionDigest(installPath, entryHooks),
    ...(options.logWarn ? { logWarn: options.logWarn } : {}),
  };

  return createCoreCatalogClaudeModsModule(host);
}

export type ClaudeModChoices = Pick<
  ClaudeModAdmissionInput,
  'admissions' | 'modsDisabled'
>;

export function holdsUnapprovedMods(
  installPath: string,
  pluginName: string,
  choices: ClaudeModChoices | undefined,
): boolean {
  const inspection = inspectClaudePluginHooks(installPath);
  if (inspection.success && !inspection.hasMods) return false;
  if (!choices) return true;
  const { admissions, modsDisabled } = choices;
  return !admissions.some(
    ({ pluginId }) =>
      pluginId.startsWith(`${pluginName}@`) &&
      evaluateClaudeModAdmission({
        enabled: true,
        authority: 'ok',
        admissions,
        modsDisabled,
        selectedPlugins: [{ pluginId, installPath }],
        ambientPlugins: [],
      }).stripSelectedPlugins.length === 0,
  );
}
