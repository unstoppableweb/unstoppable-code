import { join } from 'node:path';
import { readClaudePluginFile } from '@canopy/core-runtime/node/claude-settings-file';
import { isRecord } from '../lib/type-guards';
import { parseClaudeJsonFile } from './claude-mod-admission';

async function readPolicyFile(file: string, strict: boolean): Promise<unknown> {
  try {
    return parseClaudeJsonFile(await readClaudePluginFile(file));
  } catch (error) {
    if (strict && !(isRecord(error) && error.code === 'ENOENT'))
      throw new Error('Claude plugin policy is unreadable.');
    return undefined;
  }
}

export async function readClaudeDisabledInstalledPlugins(
  claudeConfigDir: string,
  options: { strict?: boolean } = {},
): Promise<string[]> {
  const strict = options.strict === true;
  const installedFile = await readPolicyFile(
    join(claudeConfigDir, 'plugins', 'installed_plugins.json'),
    strict,
  );
  const settingsFile = await readPolicyFile(
    join(claudeConfigDir, 'settings.json'),
    strict,
  );
  const installed =
    isRecord(installedFile) && isRecord(installedFile.plugins)
      ? installedFile.plugins
      : undefined;
  const settings =
    isRecord(settingsFile) && isRecord(settingsFile.enabledPlugins)
      ? settingsFile.enabledPlugins
      : {};
  if (
    strict &&
    ((installedFile !== undefined && !installed) ||
      (settingsFile !== undefined &&
        (!isRecord(settingsFile) ||
          (settingsFile.enabledPlugins !== undefined &&
            !isRecord(settingsFile.enabledPlugins)))) ||
      Object.values(settings).some((value) => typeof value !== 'boolean'))
  )
    throw new Error('Claude plugin policy is unreadable.');
  return Object.entries(installed ?? {}).flatMap(([id, entry]) => {
    const candidates = Array.isArray(entry) ? entry : [entry];
    return settings[id] === false &&
      candidates.some(
        (candidate) =>
          isRecord(candidate) &&
          candidate.scope !== 'project' &&
          candidate.scope !== 'local',
      )
      ? [id]
      : [];
  });
}
