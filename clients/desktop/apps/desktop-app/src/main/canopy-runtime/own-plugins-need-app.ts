import { movedClaudeHome } from '@canopy/core-platform/claude-place';
import type { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import { homedir } from 'node:os';
import {
  resolveClaudeModAdmissionContext,
  resolveClaudeModConfigDirectory,
} from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { resolveAmbientClaudePluginIds } from '@canopy/execution-engine/node/claude/claude-settings';
import {
  evaluateClaudeModAdmission,
  listClaudeAutoLoadedPlugins,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { readClaudePluginsLeftOut } from './claude-plugin-check';

const SETTING_SOURCES = ['user', 'project', 'local'] as const;
const REFUSED_SETTINGS_FILE: ClaudeSettingsFileRefusedError['name'] =
  'ClaudeSettingsFileRefusedError';

async function pluginsOnlyTheAppLoads(
  projectId: string,
  cwd: string,
): Promise<string[]> {
  const environment = { runtime: 'agent', workspaceId: projectId } as const;
  const configDir = resolveClaudeModConfigDirectory({ cwd, environment });
  const turnedOn = [
    ...(await resolveAmbientClaudePluginIds({
      home: homedir(),
      cwd,
      configDir,
      settingSources: SETTING_SOURCES,
    })),
    ...listClaudeAutoLoadedPlugins({
      claudeConfigDir: configDir,
      projectPaths: [cwd],
      settingSources: SETTING_SOURCES,
    }).map(({ pluginId }) => pluginId),
  ];
  if (turnedOn.length === 0) return [];
  const env = getEnhancedEnv({ environment });
  if (env.CLAUDE_CONFIG_DIR?.trim() || movedClaudeHome(env) !== undefined) {
    const { claudeFolderOf } = await import('./electron-daemon-owner');
    if ((await claudeFolderOf(projectId))?.followed !== true) return turnedOn;
  }
  const { claudeModAdmissions, claudeModsDisabled } =
    await readPreferencesFile();
  const leftOut = await readClaudePluginsLeftOut({
    folder: cwd,
    configDir,
    admissions: claudeModAdmissions,
    modsDisabled: claudeModsDisabled,
  });
  if (leftOut.length === 0) return [];
  const context = await resolveClaudeModAdmissionContext({ cwd, environment });
  const refused =
    context &&
    evaluateClaudeModAdmission({ ...context, selectedPlugins: [] }).settings
      ?.enabledPlugins;
  return leftOut.filter((id) => refused?.[id] !== false);
}

export async function ownPluginsNeedApp(
  projectId: string,
  cwd: string,
): Promise<boolean> {
  try {
    return (await pluginsOnlyTheAppLoads(projectId, cwd)).length > 0;
  } catch (error) {
    const name =
      typeof error === 'object' && error !== null && 'name' in error
        ? String(error.name)
        : 'unknown';
    logMainProcessWarn("[chat] Couldn't check the person's own plugins", {
      error: name,
    });
    return name !== REFUSED_SETTINGS_FILE;
  }
}
