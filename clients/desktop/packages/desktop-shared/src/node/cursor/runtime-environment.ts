import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import {
  isStepStartupInjectionName,
  stepEnvironmentNameLabel,
} from '../provider-process/step-environment';

function isAlreadyExists(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return false;
  const { code }: { code?: unknown } = error;
  return code === 'EEXIST';
}

function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function readWindowsProgramData(
  env: NodeJS.ProcessEnv | undefined,
): string | undefined {
  if (!env) return undefined;
  for (const [key, value] of Object.entries(env)) {
    if (
      key.toUpperCase() === 'PROGRAMDATA' &&
      typeof value === 'string' &&
      value.trim().length > 0
    ) {
      return value;
    }
  }
  return undefined;
}

function trustedWindowsProgramData(): string {
  return readWindowsProgramData(process.env) ?? 'C:\\ProgramData';
}

async function rejectSystemHooks(platform: NodeJS.Platform): Promise<void> {
  const file =
    platform === 'darwin'
      ? '/Library/Application Support/Cursor/hooks.json'
      : platform === 'win32'
        ? join(trustedWindowsProgramData(), 'Cursor', 'hooks.json')
        : '/etc/cursor/hooks.json';
  try {
    await lstat(file);
  } catch (error) {
    if (missing(error)) return;
  }
  throw new Error(
    'Cursor setup is unavailable while system-wide Cursor hooks are configured or cannot be checked.',
  );
}

async function privateDirectory(directory: string): Promise<void> {
  try {
    const existing = await lstat(directory);
    if (!existing.isDirectory() || existing.isSymbolicLink())
      throw new Error('Cursor private environment is invalid.');
    return;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('Cursor private environment is invalid.');
}

async function bridgeKeychains(home: string): Promise<void> {
  const target = await realpath(join(homedir(), 'Library', 'Keychains'));
  const library = join(home, 'Library');
  await privateDirectory(library);
  await privateSymlink(
    target,
    join(library, 'Keychains'),
    'Cursor credential storage link is invalid.',
  );
}

async function privateSymlink(
  target: string,
  link: string,
  invalidMessage: string,
): Promise<void> {
  try {
    await symlink(
      target,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    let existing: string;
    try {
      existing = await readlink(link);
    } catch {
      throw new Error(invalidMessage);
    }
    if (existing === target) return;
    let same = false;
    try {
      same = (await realpath(link)) === (await realpath(target));
    } catch {
      same = false;
    }
    if (!same) throw new Error(invalidMessage);
  }
}

async function preparePrivateHome(
  root: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const home = join(root, 'home');
  await privateDirectory(home);
  if (platform === 'darwin') await bridgeKeychains(home);
  return home;
}

async function prepareHomeOverlay(
  overlay: string,
  sharedHome: string,
  platform: NodeJS.Platform,
): Promise<void> {
  await mkdir(dirname(overlay), { recursive: true, mode: 0o700 });
  await privateDirectory(overlay);
  if (platform === 'darwin') await bridgeKeychains(overlay);
  const cursorDir = join(overlay, '.cursor');
  await privateDirectory(cursorDir);
  const builtins = join(sharedHome, '.cursor', 'skills-cursor');
  let hasBuiltins = false;
  try {
    hasBuiltins = (await lstat(builtins)).isDirectory();
  } catch (error) {
    if (!missing(error)) throw error;
  }
  if (hasBuiltins)
    await privateSymlink(
      builtins,
      join(cursorDir, 'skills-cursor'),
      'Cursor built-in skills link is invalid.',
    );
}

const REFUSED_ENVIRONMENT_NAMES: readonly string[] = [
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

const WINDOWS_SHELL_SELECTION_NAMES: readonly string[] = ['SHELL', 'MSYSTEM'];

function refusesCursorEnvironmentName(
  name: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    name.startsWith('CURSOR_') ||
    name.startsWith('AGENT_CLI_') ||
    name.startsWith('GIT_CONFIG_') ||
    REFUSED_ENVIRONMENT_NAMES.includes(name) ||
    (platform === 'win32' && WINDOWS_SHELL_SELECTION_NAMES.includes(name))
  );
}

export function withheldCursorEnvironmentNames(
  requested: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const withheld = new Set<string>();
  for (const key of Object.keys(requested ?? {})) {
    if (
      refusesCursorEnvironmentName(key.toUpperCase(), platform) ||
      isStepStartupInjectionName(key)
    )
      withheld.add(stepEnvironmentNameLabel(key));
  }
  return Array.from(withheld).sort();
}

export interface CursorRuntimeEnvironmentOptions {
  homeOverlay?: string;
  stateOverlay?: string;
}

export async function prepareCursorRuntimeEnvironment(
  root: string,
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  options?: CursorRuntimeEnvironmentOptions,
): Promise<NodeJS.ProcessEnv> {
  await rejectSystemHooks(platform);
  await privateDirectory(root);
  const home = await preparePrivateHome(root, platform);
  const overlay = options?.homeOverlay;
  if (overlay !== undefined) await prepareHomeOverlay(overlay, home, platform);
  const state = options?.stateOverlay;
  if (state !== undefined) {
    await mkdir(dirname(state), { recursive: true, mode: 0o700 });
    await privateDirectory(state);
  }
  const configDir = join(state ?? root, 'config');
  const cache = join(root, 'compile-cache');
  const data = join(state ?? root, 'data');
  const xdgConfig = join(home, '.config');
  const xdgDataParent = join(home, '.local');
  const xdgData = join(xdgDataParent, 'share');
  const xdgCache = join(home, '.cache');
  const appDataParent = join(home, 'AppData');
  const roamingAppData = join(appDataParent, 'Roaming');
  const localAppData = join(appDataParent, 'Local');
  for (const directory of [
    configDir,
    cache,
    data,
    xdgConfig,
    xdgDataParent,
    xdgData,
    xdgCache,
    ...(platform === 'win32'
      ? [appDataParent, roamingAppData, localAppData]
      : []),
  ]) {
    await privateDirectory(directory);
  }
  const file = join(configDir, 'cli-config.json');
  let config: Record<string, unknown> = {
    version: 1,
    editor: { vimMode: false },
    permissions: { allow: [], deny: [] },
  };
  try {
    if (!(await lstat(file)).isFile()) throw new Error('Not a regular file');
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
      config = { ...config, ...parsed, permissions: config.permissions };
  } catch {}
  const temporary = join(configDir, `.config-${randomUUID()}`);
  try {
    await writeFile(
      temporary,
      JSON.stringify({ ...config, channel: 'static' }),
      { mode: 0o600, flag: 'wx' },
    );
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return cursorRuntimeEnvironment(root, base, platform, options);
}

export function cursorRuntimeEnvironment(
  root: string,
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  options?: CursorRuntimeEnvironmentOptions,
): NodeJS.ProcessEnv {
  const home = join(root, 'home');
  const overlay = options?.homeOverlay;
  const state = options?.stateOverlay ?? root;
  const env = { ...base };
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (
      refusesCursorEnvironmentName(name, platform) ||
      (platform === 'win32' && name === 'PROGRAMDATA')
    )
      delete env[key];
  }
  return {
    ...env,
    ...(platform === 'win32'
      ? {
          ProgramData: trustedWindowsProgramData(),
          USERPROFILE: overlay ?? home,
          APPDATA: join(home, 'AppData', 'Roaming'),
          LOCALAPPDATA: join(home, 'AppData', 'Local'),
        }
      : {}),
    HOME: overlay ?? home,
    ZDOTDIR: overlay ?? home,
    ...(overlay !== undefined ? { npm_config_cache: join(home, '.npm') } : {}),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    CURSOR_CONFIG_DIR: join(state, 'config'),
    CURSOR_DATA_DIR: join(state, 'data'),
    NODE_COMPILE_CACHE: join(root, 'compile-cache'),
    NO_OPEN_BROWSER: '1',
  };
}

const CANONICAL_HOME_ENVIRONMENT_KEYS: readonly string[] = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
  'PROGRAMDATA',
];

export function sanitizeCursorStepEnvironment(
  environment: Readonly<Record<string, string>>,
  preservePath = false,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => {
      const name = key.toUpperCase();
      return (
        (!preservePath || name !== 'PATH') &&
        !CANONICAL_HOME_ENVIRONMENT_KEYS.includes(name) &&
        !isStepStartupInjectionName(name)
      );
    }),
  );
}

export function prepareCursorStepEnvironment(
  stateDir: string,
  baseEnvironment: NodeJS.ProcessEnv,
  stepEnvironment: Record<string, string>,
): Promise<NodeJS.ProcessEnv> {
  return prepareCursorRuntimeEnvironment(stateDir, {
    ...baseEnvironment,
    ...sanitizeCursorStepEnvironment(stepEnvironment),
    NO_OPEN_BROWSER: '1',
  });
}
