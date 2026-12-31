import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { readClaudePluginFile } from '@canopy/core-runtime/node/claude-settings-file';
import { parseClaudeJsonFile } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { isClaudeModPluginId } from '@canopy/execution-engine/types/claude-mod-admission';
import { claudeMarketplaceNames } from '@canopy/execution-engine/lib/claude-marketplace-names';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissingFile(file: string): boolean {
  try {
    statSync(file);
    return false;
  } catch (error) {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return parseClaudeJsonFile(await readClaudePluginFile(file));
  } catch {
    return null;
  }
}

export function claudeInstalledPluginsMap(
  installedFile: unknown,
): Record<string, unknown> | null {
  return isRecord(installedFile) && isRecord(installedFile.plugins)
    ? installedFile.plugins
    : null;
}

export function installPathOf(candidate: unknown): string | undefined {
  if (!isRecord(candidate)) return undefined;
  if (typeof candidate.installPath === 'string') return candidate.installPath;
  if (typeof candidate.path === 'string') return candidate.path;
  if (typeof candidate.installLocation === 'string')
    return candidate.installLocation;
  return undefined;
}

export function isUserScopedInstall(
  candidate: Record<string, unknown>,
): boolean {
  return candidate.scope !== 'project' && candidate.scope !== 'local';
}

function enabledPluginsOf(settings: unknown): Record<string, unknown> {
  return isRecord(settings) && isRecord(settings.enabledPlugins)
    ? settings.enabledPlugins
    : {};
}

function configuredSources(
  settingSources: readonly SettingSource[] | undefined,
): readonly SettingSource[] {
  return settingSources ?? ['user', 'project', 'local'];
}

function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function isPluginInstallRoot(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function scopeRank(scope: unknown): number {
  if (scope === 'local') return 2;
  if (scope === 'project') return 1;
  return 0;
}

export async function readClaudeEnabledPlugins(
  claudeConfigDir: string,
  projectPath?: string,
  settingSources?: readonly SettingSource[],
  options?: { readonly includeMissingInstalls?: boolean },
): Promise<Map<string, string> | null> {
  const sources = configuredSources(settingSources);
  if (sources.length === 0) return new Map();
  const installedFile = path.join(
    claudeConfigDir,
    'plugins',
    'installed_plugins.json',
  );
  if (isMissingFile(installedFile)) return new Map();
  const plugins = claudeInstalledPluginsMap(await readJson(installedFile));
  if (!plugins) return null;
  const project =
    projectPath === undefined ? undefined : canonicalPath(projectPath);
  const userSettings = sources.includes('user')
    ? enabledPluginsOf(
        await readJson(path.join(claudeConfigDir, 'settings.json')),
      )
    : {};
  const projectSettings =
    project === undefined || !sources.includes('project')
      ? {}
      : enabledPluginsOf(
          await readJson(path.join(project, '.claude', 'settings.json')),
        );
  const localSettings =
    project === undefined || !sources.includes('local')
      ? {}
      : enabledPluginsOf(
          await readJson(path.join(project, '.claude', 'settings.local.json')),
        );
  const enabled = new Map<string, string>();
  for (const [key, entry] of Object.entries(plugins)) {
    const setting =
      localSettings[key] ?? projectSettings[key] ?? userSettings[key];
    if (setting === false) continue;
    const candidates = Array.isArray(entry) ? entry : [entry];
    let best: { rank: number; installPath: string } | undefined;
    for (const candidate of candidates) {
      if (!isRecord(candidate)) continue;
      const installPath = installPathOf(candidate);
      if (
        !installPath ||
        (!options?.includeMissingInstalls && !isPluginInstallRoot(installPath))
      )
        continue;
      if (!isUserScopedInstall(candidate)) {
        if (
          project === undefined ||
          typeof candidate.projectPath !== 'string' ||
          canonicalPath(candidate.projectPath) !== project
        )
          continue;
      }
      const rank = scopeRank(candidate.scope);
      if (best === undefined || rank > best.rank) {
        best = { rank, installPath: path.resolve(installPath) };
      }
    }
    if (best) enabled.set(key, best.installPath);
  }
  return enabled;
}

export type ClaudePluginInstallLookup =
  | { status: 'unreadable' }
  | { status: 'ok'; found: boolean; installPaths: readonly string[] };

export function readClaudePluginInstallPathsById(
  claudeConfigDir: string,
  pluginId: string,
): ClaudePluginInstallLookup {
  const installedPath = path.join(
    claudeConfigDir,
    'plugins',
    'installed_plugins.json',
  );
  let parsed: unknown;
  try {
    parsed = parseClaudeJsonFile(readFileSync(installedPath));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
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
      installPaths.add(path.resolve(installPath));
    }
  }
  return {
    status: 'ok',
    found: true,
    installPaths: Array.from(installPaths),
  };
}

export async function readClaudeMissingPluginInstalls(
  claudeConfigDir: string,
): Promise<string[]> {
  const plugins = claudeInstalledPluginsMap(
    await readJson(
      path.join(claudeConfigDir, 'plugins', 'installed_plugins.json'),
    ),
  );
  if (!plugins) return [];
  const userSettings = enabledPluginsOf(
    await readJson(path.join(claudeConfigDir, 'settings.json')),
  );
  const missing: string[] = [];
  for (const [key, entry] of Object.entries(plugins)) {
    if (userSettings[key] === false) continue;
    const everywhere = (Array.isArray(entry) ? entry : [entry]).filter(
      (candidate): candidate is Record<string, unknown> =>
        isRecord(candidate) && isUserScopedInstall(candidate),
    );
    if (everywhere.length === 0) continue;
    const present = everywhere.some((candidate) => {
      const installPath = installPathOf(candidate);
      return installPath !== undefined && isPluginInstallRoot(installPath);
    });
    if (!present) missing.push(key);
  }
  return missing;
}

export function registeredClaudePluginId(
  pluginId: string,
  marketplaces: readonly Parameters<typeof claudeMarketplaceNames>[0][],
  claudeConfigDir: string,
): string {
  const separator = pluginId.indexOf('@');
  if (separator < 0) return pluginId;
  const marketplace = marketplaces.find(
    (entry) => entry.id === pluginId.slice(separator + 1),
  );
  if (!marketplace) return pluginId;
  const name = pluginId.slice(0, separator);
  for (const spelling of claudeMarketplaceNames(marketplace)) {
    const candidate = `${name}@${spelling}`;
    if (!isClaudeModPluginId(candidate)) continue;
    const lookup = readClaudePluginInstallPathsById(claudeConfigDir, candidate);
    if (lookup.status === 'ok' && lookup.found) return candidate;
  }
  return pluginId;
}
