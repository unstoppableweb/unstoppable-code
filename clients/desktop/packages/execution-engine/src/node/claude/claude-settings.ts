import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  ClaudeSettingsFileRefusedError,
  readClaudeSettingsFile,
} from '@canopy/core-runtime/node/claude-settings-file';
import { gitCommonDirKey } from '@canopy/core-runtime/node/git/git-common-dir-key';
import {
  claudeChildHome,
  effectiveClaudeConfigDir,
  findClaudeProjectGitRoot,
  inspectClaudePluginHooks,
  listClaudeAutoLoadedPlugins,
  parseClaudeJsonFile,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ClaudePluginSettings {
  readonly on: readonly string[];
  readonly off: readonly string[];
  readonly marketplaces: Readonly<Record<string, unknown>>;
}

export function parseClaudeSettingsFile(bytes: Buffer): unknown {
  const littleEndianUtf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  return parseClaudeJsonFile(
    littleEndianUtf16 ? Buffer.from(bytes.toString('utf16le')) : bytes,
  );
}

export function claudePluginSettings(bytes: Buffer): ClaudePluginSettings {
  let parsed: unknown;
  try {
    parsed = parseClaudeSettingsFile(bytes);
  } catch {
    parsed = undefined;
  }
  const { enabledPlugins, extraKnownMarketplaces } = isRecord(parsed)
    ? parsed
    : {};
  const plugins = isRecord(enabledPlugins)
    ? Object.entries(enabledPlugins)
    : [];
  const isOff = (value: unknown): boolean => value === false || value === null;
  return {
    on: plugins.filter(([, value]) => !isOff(value)).map(([id]) => id),
    off: plugins.filter(([, value]) => isOff(value)).map(([id]) => id),
    marketplaces: isRecord(extraKnownMarketplaces)
      ? extraKnownMarketplaces
      : {},
  };
}

export interface AmbientPluginSources {
  readonly home: string;
  readonly cwd: string;
  readonly configDir?: string;
  readonly settingSources?: readonly SettingSource[];
}

export function settingsFiles(options: AmbientPluginSources): string[] {
  const sources = options.settingSources ?? ['user', 'project', 'local'];
  const files: string[] = [];
  if (sources.includes('user')) {
    files.push(
      options.configDir
        ? path.join(options.configDir, 'settings.json')
        : path.join(options.home, '.claude', 'settings.json'),
    );
  }
  if (sources.includes('project')) {
    files.push(path.join(options.cwd, '.claude', 'settings.json'));
  }
  if (sources.includes('local')) {
    files.push(path.join(options.cwd, '.claude', 'settings.local.json'));
  }
  return files;
}

export async function resolveAmbientClaudePluginIds(
  options: AmbientPluginSources,
): Promise<string[]> {
  const ids = await Promise.all(
    settingsFiles(options).map((file) =>
      readClaudeSettingsFile(file).then(
        (bytes) => claudePluginSettings(bytes).on,
        (error: unknown) => {
          if (error instanceof ClaudeSettingsFileRefusedError) throw error;
          return [];
        },
      ),
    ),
  );
  return Array.from(new Set(ids.flat())).sort();
}

export function resolveAutoLoadedClaudeModPluginIds(options: {
  readonly home: string;
  readonly cwd: string;
  readonly configDir?: string;
  readonly settingSources?: readonly SettingSource[];
}): string[] {
  const cwd = path.resolve(options.cwd);
  const gitRoot = findClaudeProjectGitRoot(cwd);
  const plugins = listClaudeAutoLoadedPlugins({
    claudeConfigDir: options.configDir ?? path.join(options.home, '.claude'),
    projectPaths: gitRoot && gitRoot !== cwd ? [cwd, gitRoot] : [cwd],
    settingSources: options.settingSources ?? ['user', 'project', 'local'],
  });
  const ids = plugins.flatMap(({ pluginId, installPath }) => {
    if (installPath === null) return [pluginId];
    const inspection = inspectClaudePluginHooks(installPath);
    return !inspection.success || inspection.hasMods ? [pluginId] : [];
  });
  return Array.from(new Set(ids)).sort();
}

export interface ClaudeManagedSettings {
  readonly files: readonly string[];
  readonly folder: string;
}

export function claudeManagedSettings(
  os: PlatformOperatingSystem | null,
  user: string,
): ClaudeManagedSettings {
  if (os === 'win32') {
    const root = 'C:\\Program Files\\ClaudeCode';
    return {
      files: [path.win32.join(root, 'managed-settings.json')],
      folder: path.win32.join(root, 'managed-settings.d'),
    };
  }
  const root =
    os === 'darwin'
      ? '/Library/Application Support/ClaudeCode'
      : '/etc/claude-code';
  const profile = 'com.anthropic.claudecode.plist';
  return {
    files: [
      path.posix.join(root, 'managed-settings.json'),
      ...(os === 'darwin'
        ? [
            path.posix.join('/Library/Managed Preferences', profile),
            path.posix.join('/Library/Managed Preferences', user, profile),
          ]
        : []),
    ],
    folder: path.posix.join(root, 'managed-settings.d'),
  };
}

function hostUserName(): string {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}

export const hostClaudeManagedSettings = (): ClaudeManagedSettings =>
  claudeManagedSettings(hostOperatingSystem(), hostUserName());

function isAbsent(error: unknown): boolean {
  return (
    isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;

async function readSmallFile(file: string): Promise<Buffer> {
  const found = await stat(file);
  if (!found.isFile() || found.size > MAX_SETTINGS_BYTES) {
    throw new Error('Not a regular file of at most 2 MB.');
  }
  return await readFile(file);
}

async function mayExist(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    return !isAbsent(error);
  }
}

export type ClaudeRuleList = 'deny' | 'ask';

type SettingsMay = (settings: Readonly<Record<string, unknown>>) => boolean;

const holdsRuleIn =
  (lists: readonly ClaudeRuleList[]): SettingsMay =>
  ({ permissions }) => {
    if (permissions === undefined) return false;
    if (!isRecord(permissions)) return true;
    if (permissions.denyInsteadOfPrompting === true) return true;
    return lists.some((list) => {
      const rules = permissions[list];
      return (
        rules !== undefined && !(Array.isArray(rules) && rules.length === 0)
      );
    });
  };

const allowsSandboxedCommandsUnasked: SettingsMay = ({ sandbox }) => {
  if (sandbox === undefined) return false;
  if (!isRecord(sandbox)) return true;
  const { autoAllowBashIfSandboxed: allows } = sandbox;
  return allows !== undefined && allows !== false;
};

export async function claudeSettingsMay(
  file: string,
  may: SettingsMay,
  brokenFileMay = true,
): Promise<boolean> {
  let bytes: Buffer;
  try {
    bytes = await readSmallFile(file);
  } catch (error) {
    return !isAbsent(error);
  }
  let settings: unknown;
  try {
    settings = parseClaudeSettingsFile(bytes);
  } catch {
    return brokenFileMay;
  }
  if (!isRecord(settings)) return true;
  if ('policyHelper' in settings || 'policyHelpers' in settings) return true;
  return may(settings);
}

async function managedFiles({
  files,
  folder,
}: ClaudeManagedSettings): Promise<string[]> {
  try {
    const names = await readdir(folder);
    return [
      ...files,
      ...names
        .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
        .map((name) => path.join(folder, name)),
    ];
  } catch (error) {
    if (isAbsent(error)) return [...files];
    throw error;
  }
}

async function mainCheckout(gitRoot: string): Promise<string> {
  const common = await gitCommonDirKey(gitRoot, {
    stat: (file) => stat(file),
    realpath: (file) => realpath(file),
    readText: async (file) => (await readSmallFile(file)).toString('utf8'),
  });
  return path.basename(common) === '.git' ? path.dirname(common) : common;
}

export async function claudeProjectSettingsFiles(
  cwd: string,
  includeMainProject = false,
): Promise<string[]> {
  const gitRoot = findClaudeProjectGitRoot(cwd);
  const own = [cwd, ...(gitRoot === undefined ? [] : [gitRoot])].flatMap(
    (folder) => [
      path.join(folder, '.claude', 'settings.json'),
      path.join(folder, '.claude', 'settings.local.json'),
    ],
  );
  if (gitRoot === undefined) return own;
  const main = await mainCheckout(gitRoot);
  return [
    ...own,
    path.join(main, '.claude', 'settings.local.json'),
    ...(includeMainProject
      ? [path.join(main, '.claude', 'settings.json')]
      : []),
  ];
}

function userConfigFolders(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const home = claudeChildHome(env, hostOperatingSystem() === 'win32');
  const { CLAUDE_CONFIG_DIR: configDir, USERPROFILE: profile } = env;
  return [
    effectiveClaudeConfigDir(undefined, cwd, home),
    ...(profile?.trim()
      ? [effectiveClaudeConfigDir(undefined, cwd, profile)]
      : []),
    ...(configDir === undefined
      ? []
      : [effectiveClaudeConfigDir(configDir, cwd)]),
  ];
}

interface ClaudeSettingsPlaces {
  readonly cwds: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly managed?: ClaudeManagedSettings;
}

async function anySettingsMay(
  { cwds, env, managed = hostClaudeManagedSettings() }: ClaudeSettingsPlaces,
  may: SettingsMay,
  brokenFileMay = true,
): Promise<boolean> {
  try {
    const [managedByOrganization, ...ofProjects] = await Promise.all([
      managedFiles(managed),
      ...cwds.map((cwd) => claudeProjectSettingsFiles(cwd)),
    ]);
    const folders = Array.from(
      new Set(cwds.flatMap((cwd) => userConfigFolders(cwd, env))),
    );
    const ofOrganization = new Set([
      ...managedByOrganization,
      ...folders.map((folder) => path.join(folder, 'remote-settings.json')),
    ]);
    const own = new Set([
      ...ofProjects.flat(),
      ...folders.map((folder) => path.join(folder, 'settings.json')),
    ]);
    const held = await Promise.all([
      ...Array.from(ofOrganization, (file) => claudeSettingsMay(file, may)),
      ...Array.from(own, (file) => claudeSettingsMay(file, may, brokenFileMay)),
      ...folders.map((folder) =>
        mayExist(path.join(folder, 'state', 'hybrid-settings.json')),
      ),
    ]);
    return held.includes(true);
  } catch {
    return true;
  }
}

export const mayHoldClaudeRules = ({
  lists,
  ...places
}: ClaudeSettingsPlaces & {
  readonly lists: readonly ClaudeRuleList[];
}): Promise<boolean> => anySettingsMay(places, holdsRuleIn(lists));

export const mayRunClaudeCommandsUnasked = (
  places: ClaudeSettingsPlaces,
): Promise<boolean> =>
  anySettingsMay(places, allowsSandboxedCommandsUnasked, false);

const CLAUDE_SETTINGS_ROUTE_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

export async function readClaudeUserSettingsRouteEnv(
  configDir: string,
): Promise<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = parseClaudeJsonFile(
      await readClaudeSettingsFile(path.join(configDir, 'settings.json')),
    );
  } catch (error) {
    if (error instanceof ClaudeSettingsFileRefusedError) throw error;
    return {};
  }
  const env = isRecord(parsed) ? parsed.env : undefined;
  if (!isRecord(env)) return {};
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        CLAUDE_SETTINGS_ROUTE_ENV.has(entry[0]) &&
        typeof entry[1] === 'string' &&
        entry[1].trim() !== '',
    ),
  );
}

export function delegatedClaudeConfigDirectory(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const value = environment.CLAUDE_CONFIG_DIR;
  return value && path.isAbsolute(value) ? value : undefined;
}
