import { homedir } from 'node:os';
import * as path from 'node:path';
import { hostOperatingSystem } from './host-platform';

type Environment = Readonly<Record<string, string | undefined>>;

export interface ClaudePlace {
  readonly home?: string;
  readonly configDir?: string;
}

const onWindows = (): boolean => hostOperatingSystem() === 'win32';

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

export const claudePlaceName = ({
  home,
  configDir,
}: ClaudePlace): string | undefined =>
  home === undefined
    ? configDir
    : JSON.stringify({ home, ...(configDir !== undefined && { configDir }) });

export function claudePlaceOf(name: string): ClaudePlace {
  if (!name.startsWith('{')) return { configDir: name };
  try {
    const parsed: unknown = JSON.parse(name);
    if (!parsed || typeof parsed !== 'object' || !('home' in parsed))
      return { configDir: name };
    const { home } = parsed;
    const configDir = 'configDir' in parsed ? parsed.configDir : undefined;
    if (isText(home) && (configDir === undefined || isText(configDir)))
      return { home, ...(configDir !== undefined && { configDir }) };
  } catch {}
  return { configDir: name };
}

export const claudeConfigFolder = (name: string): string => {
  const { home, configDir } = claudePlaceOf(name);
  return configDir ?? path.join(home ?? homedir(), '.claude');
};

export const claudePlaceEnvironment = (
  name: string,
): Record<string, string> => {
  const { home, configDir } = claudePlaceOf(name);
  return {
    ...(home !== undefined && { HOME: home }),
    ...(configDir !== undefined && { CLAUDE_CONFIG_DIR: configDir }),
  };
};

export function claudeChildHome(
  env: Readonly<Record<string, string | undefined>>,
  windows: boolean,
): string | undefined {
  const read = (name: string): string | undefined => {
    if (!windows) return env[name]?.trim() ? env[name] : undefined;
    const passed = Object.keys(env)
      .filter((key) => key.toUpperCase() === name)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))[0];
    const value = passed === undefined ? undefined : env[passed];
    return value?.trim() ? value : undefined;
  };
  return read('HOME') ?? (windows ? read('USERPROFILE') : undefined);
}

export function movedClaudeHome(
  settings: Environment,
  usual: string = homedir(),
  windows = onWindows(),
): string | undefined {
  const home = claudeChildHome(settings, windows);
  return home === undefined || path.resolve(home) === path.resolve(usual)
    ? undefined
    : home;
}

export function claudeFolderInMovedHome(
  settings: Environment,
): string | undefined {
  const home = movedClaudeHome(settings);
  return home === undefined ? undefined : path.join(home, '.claude');
}
