import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import {
  type SdkPluginConfig,
  type SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  effectiveClaudeConfigDir,
  evaluateClaudeModAdmission,
  findClaudeProjectGitRoot,
  inspectClaudePluginHooks,
  isClaudeModAdmissionLaunch,
  listClaudeAutoLoadedPlugins,
  listClaudeSessionModIds,
  listClaudeSessionMods,
  readClaudeMarketplaceEntryHooks,
  type ClaudeModAdmissionInput,
  type ClaudeModAdmissionLaunch,
  type ClaudeModPluginInput,
  type ClaudeModLaunchPlugin,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { projectClaudePluginForLaunch } from '@canopy/execution-engine/node/plugins/claude-mod-projection';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import type { ResolveEnvironmentRequest } from '@canopy/execution-engine/types/user-environment';
import {
  isClaudeModPluginId,
  isSkippedClaudeMod,
  type SkippedClaudeMod,
} from '@canopy/execution-engine/types/claude-mod-admission';
import type { ClaudeModAdmission } from '@canopy/execution-engine/types/claude-mod-admission';
import { claudeRuntimeHostPort } from '@canopy/core-runtime/node/agent/providers/claude';

export type ClaudeModLaunchPluginRequest = SdkPluginConfig & {
  pluginId?: string;
  sourcePath?: string;
};

export interface ClaudeModAdmissionEnvironment {
  home?: string;
  environment?: ResolveEnvironmentRequest | false;
  claudeConfigDir?: string;
}

export interface ResolveClaudeModAdmissionLaunchOptions extends ClaudeModAdmissionEnvironment {
  cwd: string;
  settingSources?: readonly SettingSource[];
  sessionId?: string;
  plugins?: readonly ClaudeModLaunchPluginRequest[];
  projectionRootDir?: string;
}

export type ClaudeModAdmissionContext = Omit<
  ClaudeModAdmissionInput,
  'selectedPlugins'
>;

const DEFAULT_SETTING_SOURCES: readonly SettingSource[] = [
  'user',
  'project',
  'local',
];

export function resolveClaudeModConfigDirectory(
  options: ClaudeModAdmissionEnvironment & { cwd: string },
): string {
  const childEnv = getEnhancedEnv(
    options.environment !== undefined
      ? { environment: options.environment }
      : {},
  );
  return effectiveClaudeConfigDir(
    options.claudeConfigDir ?? childEnv.CLAUDE_CONFIG_DIR,
    options.cwd,
    options.home ?? childEnv.HOME,
  );
}

function selectedPluginIdentity(
  plugin: ClaudeModLaunchPluginRequest,
  index: number,
  cwd: string,
): ClaudeModPluginInput {
  const installPath = path.resolve(cwd, plugin.sourcePath ?? plugin.path);
  if (isClaudeModPluginId(plugin.pluginId)) {
    return { pluginId: plugin.pluginId, installPath };
  }
  const inspection = inspectClaudePluginHooks(installPath);
  const manifestName =
    inspection.success && typeof inspection.manifest?.name === 'string'
      ? inspection.manifest.name
      : undefined;
  const safeName =
    manifestName && /^[^@\s/\\]+$/.test(manifestName)
      ? manifestName
      : `local-${index + 1}`;
  return { pluginId: `${safeName}@inline`, installPath };
}

function addSkippedMod(
  skipped: SkippedClaudeMod[],
  entry: SkippedClaudeMod,
): void {
  if (!isSkippedClaudeMod(entry)) return;
  if (
    skipped.some(
      (existing) =>
        existing.pluginId === entry.pluginId &&
        existing.source === entry.source &&
        existing.reason === entry.reason,
    )
  ) {
    return;
  }
  skipped.push(entry);
}

type PreferencesRead = Awaited<
  ReturnType<
    ReturnType<typeof claudeRuntimeHostPort>['readPreferencesFileDetailed']
  >
>;

async function projectPluginsKeptOff(
  { authority, preferences }: PreferencesRead,
  {
    configDirectory,
    projectPaths,
    settingSources,
  }: {
    readonly configDirectory: string;
    readonly projectPaths: readonly string[];
    readonly settingSources: readonly SettingSource[];
  },
): Promise<string[]> {
  const refusals = preferences.claudeProjectServerRefusals ?? [];
  if (authority !== 'unreadable' && refusals.length === 0) return [];
  const turnedOnIn = async (
    sources: readonly SettingSource[],
  ): Promise<string[]> => [
    ...(
      await Promise.all(
        projectPaths.map((cwd) =>
          claudeRuntimeHostPort().resolveAmbientClaudePluginIds({
            home: homedir(),
            cwd,
            configDir: configDirectory,
            settingSources: sources,
          }),
        ),
      )
    ).flat(),
    ...listClaudeAutoLoadedPlugins({
      claudeConfigDir: configDirectory,
      projectPaths,
      settingSources: sources,
    }).map(({ pluginId }) => pluginId),
  ];
  const [folder] = projectPaths.slice(-1);
  const project = await realpath(folder ?? '.').catch(() => undefined);
  const keptOff =
    authority === 'unreadable'
      ? await turnedOnIn(settingSources.filter((source) => source !== 'user'))
      : refusals
          .filter((each) => project === undefined || each.folder === project)
          .map(({ pluginId }) => pluginId);
  if (keptOff.length === 0) return [];
  const ofPerson = new Set(
    settingSources.includes('user') ? await turnedOnIn(['user']) : [],
  );
  return [...new Set(keptOff)].filter((id) => !ofPerson.has(id));
}

export async function resolveClaudeModAdmissionContext(
  options: ClaudeModAdmissionEnvironment & {
    cwd: string;
    settingSources?: readonly SettingSource[];
    sessionId?: string;
  },
): Promise<ClaudeModAdmissionContext | undefined> {
  const host = claudeRuntimeHostPort();
  const enabled = host.isFeatureFlagEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
  );
  if (!path.isAbsolute(options.cwd)) {
    if (!enabled) return undefined;
    throw new Error('Claude Mod admission requires an absolute launch cwd.');
  }

  const settingSources = options.settingSources ?? DEFAULT_SETTING_SOURCES;
  const configDirectory = resolveClaudeModConfigDirectory(options);
  const preferenceRead = await host.readPreferencesFileDetailed();
  const gitRoot = findClaudeProjectGitRoot(options.cwd);
  const projectPaths =
    gitRoot && gitRoot !== path.resolve(options.cwd)
      ? [options.cwd, gitRoot]
      : [options.cwd];
  const keptOff = (
    await projectPluginsKeptOff(preferenceRead, {
      configDirectory,
      projectPaths,
      settingSources,
    })
  ).map((pluginId): ClaudeModPluginInput => ({
    pluginId,
    installPath: null,
    notLoaded: true,
  }));
  if (!enabled) {
    return keptOff.length === 0
      ? undefined
      : {
          enabled: false,
          claudeConfigDir: configDirectory,
          authority: preferenceRead.authority,
          admissions: [],
          modsDisabled: false,
          ambientPlugins: keptOff,
        };
  }
  if (preferenceRead.authority === 'unreadable') {
    host.logWarn(
      'Claude Mod preferences are unreadable; no admissions are active.',
    );
  }
  const admissions: readonly ClaudeModAdmission[] =
    preferenceRead.authority === 'ok'
      ? preferenceRead.preferences.claudeModAdmissions
      : [];
  const modsDisabled =
    preferenceRead.authority === 'ok' &&
    preferenceRead.preferences.claudeModsDisabled;

  const allAmbientIds = new Set<string>();
  const enabledInstalls = new Map<string, Set<string>>();
  let enabledPluginsRead = true;
  const autoLoadedIds = new Set<string>();
  for (const projectPath of projectPaths) {
    for (const pluginId of await host.resolveAmbientClaudePluginIds({
      home: homedir(),
      cwd: projectPath,
      configDir: configDirectory,
      settingSources,
    })) {
      allAmbientIds.add(pluginId);
    }
    const enabledPlugins = await host.readClaudeEnabledPlugins(
      configDirectory,
      projectPath,
      settingSources,
    );
    if (enabledPlugins === null) enabledPluginsRead = false;
    for (const [pluginId, installPath] of enabledPlugins ?? []) {
      allAmbientIds.add(pluginId);
      const paths = enabledInstalls.get(pluginId) ?? new Set<string>();
      paths.add(installPath);
      enabledInstalls.set(pluginId, paths);
    }
  }
  for (const { pluginId, installPath } of listClaudeAutoLoadedPlugins({
    claudeConfigDir: configDirectory,
    projectPaths,
    settingSources,
  })) {
    allAmbientIds.add(pluginId);
    autoLoadedIds.add(pluginId);
    if (installPath === null) continue;
    const paths = enabledInstalls.get(pluginId) ?? new Set<string>();
    paths.add(installPath);
    enabledInstalls.set(pluginId, paths);
  }
  const entryHooksById = new Map(
    await Promise.all(
      Array.from(
        enabledInstalls.keys(),
        async (pluginId): Promise<[string, unknown]> => [
          pluginId,
          await readClaudeMarketplaceEntryHooks(configDirectory, pluginId),
        ],
      ),
    ),
  );
  const ambientPlugins: ClaudeModPluginInput[] = Array.from(allAmbientIds)
    .sort()
    .flatMap((pluginId): ClaudeModPluginInput[] => {
      const paths = Array.from(enabledInstalls.get(pluginId) ?? []).sort();
      if (paths.length > 0) {
        const entryHooks = entryHooksById.get(pluginId);
        return paths.map((installPath) => ({
          pluginId,
          installPath,
          ...(entryHooks !== undefined && { entryHooks }),
        }));
      }
      if (autoLoadedIds.has(pluginId)) return [{ pluginId, installPath: null }];
      return enabledPluginsRead
        ? [{ pluginId, installPath: null, notLoaded: true }]
        : [{ pluginId, installPath: null, installListUnreadable: true }];
    });
  return {
    enabled: true,
    claudeConfigDir: configDirectory,
    authority: preferenceRead.authority,
    admissions,
    modsDisabled,
    ambientPlugins: [
      ...ambientPlugins.filter(
        (plugin) =>
          !keptOff.some(({ pluginId }) => pluginId === plugin.pluginId),
      ),
      ...keptOff,
    ],
    ...(options.sessionId !== undefined
      ? {
          sessionMods: listClaudeSessionMods(
            configDirectory,
            options.sessionId,
          ),
        }
      : {}),
    ...(modsDisabled || preferenceRead.authority === 'unreadable'
      ? { sessionModIds: listClaudeSessionModIds(configDirectory) }
      : {}),
  };
}

export async function resolveClaudeModAdmissionLaunch(
  options: ResolveClaudeModAdmissionLaunchOptions,
): Promise<ClaudeModAdmissionLaunch | undefined> {
  const context = await resolveClaudeModAdmissionContext(options);
  if (!context) return undefined;
  const settingSources = options.settingSources ?? DEFAULT_SETTING_SOURCES;

  const inputPlugins = options.plugins ?? [];
  const selectedPlugins = inputPlugins.map((plugin, index) =>
    selectedPluginIdentity(plugin, index, options.cwd),
  );
  const decision = evaluateClaudeModAdmission({ ...context, selectedPlugins });
  const stripKeys = new Set(
    decision.stripSelectedPlugins.map(
      (plugin) => `${plugin.pluginId}\0${plugin.installPath ?? ''}`,
    ),
  );
  const skippedMods = [...decision.skippedMods];
  const finalPlugins: ClaudeModLaunchPlugin[] = [];
  const projectionRootDir =
    options.projectionRootDir ??
    path.join(
      claudeRuntimeHostPort().getDataDir(),
      'claude-mod-admission-projections',
    );
  for (let index = 0; index < inputPlugins.length; index++) {
    const plugin = inputPlugins[index];
    const selected = selectedPlugins[index];
    if (!plugin || !selected) continue;
    const key = `${selected.pluginId}\0${selected.installPath ?? ''}`;
    const launchPath = path.resolve(options.cwd, plugin.path);
    if (!stripKeys.has(key)) {
      finalPlugins.push({ type: 'local', path: launchPath });
      continue;
    }
    const projection = projectClaudePluginForLaunch({
      sourcePluginPath: launchPath,
      projectionRootDir,
      removeModules: true,
      removeMcpServers: false,
    });
    if (projection.ok) {
      finalPlugins.push({ type: 'local', path: projection.path });
      continue;
    }
    if (projection.error !== undefined) {
      claudeRuntimeHostPort().reportPluginLaunchFailure(
        projection.error,
        'plugin.claude_projection',
      );
    }
    const sourceSkipped = decision.skippedMods.find(
      (entry) =>
        entry.pluginId === selected.pluginId && entry.source === 'selected',
    );
    addSkippedMod(skippedMods, {
      pluginId: selected.pluginId,
      source: 'selected',
      contentDigest: sourceSkipped?.contentDigest ?? null,
      reason: 'projection-failed',
    });
    claudeRuntimeHostPort().logWarn(
      `Claude Mod projection failed for selected plugin "${selected.pluginId}"; it was omitted from this launch.`,
    );
  }

  const launch: ClaudeModAdmissionLaunch = {
    version: 1,
    cwd: options.cwd,
    ...(context.claudeConfigDir
      ? { claudeConfigDir: context.claudeConfigDir }
      : {}),
    settingSources,
    ...(decision.settings ? { settings: decision.settings } : {}),
    plugins: finalPlugins,
    skippedMods,
  };
  if (!isClaudeModAdmissionLaunch(launch)) {
    throw new Error(
      'Claude Mod admission produced an invalid launch decision.',
    );
  }
  return launch;
}
