import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { CLAUDE_PROVIDER_ENV } from '@canopy/core-runtime/user-environment';

export const DISABLED_FLAG_VALUES: ReadonlySet<string> = new Set([
  '0',
  'false',
  'off',
  'no',
]);

export type ClaudeLogin = 'saved' | 'shell';

function namesOtherFolder(
  named: string | undefined,
  platform: ReturnType<typeof hostOperatingSystem>,
  home: string,
): boolean {
  const folder = (named ?? '').trim();
  return (
    folder !== '' &&
    (platform === 'darwin' || resolve(folder) !== join(home, '.claude'))
  );
}

export function sharesClaudeFolder(
  one: string | undefined,
  other: string | undefined,
): boolean {
  const [first, second] = [one, other].map((named) =>
    namesOtherFolder(named, hostOperatingSystem(), homedir())
      ? resolve((named ?? '').trim())
      : undefined,
  );
  return first === second;
}

export function usesOtherClaudeFolder(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return namesOtherFolder(
    env.CLAUDE_CONFIG_DIR,
    hostOperatingSystem(),
    homedir(),
  );
}

export function claudeLoginIn(
  env: Readonly<Record<string, string | undefined>>,
  platform: ReturnType<typeof hostOperatingSystem>,
  home: string,
): ClaudeLogin {
  const values = new Map(
    Object.entries(env).map(([name, value]) => [
      name.toUpperCase(),
      (value ?? '').trim(),
    ]),
  );
  const namesAnother = [...CLAUDE_PROVIDER_ENV].some((name) => {
    const value = values.get(name) ?? '';
    return (
      value !== '' &&
      !(
        name.startsWith('CLAUDE_CODE_USE_') &&
        DISABLED_FLAG_VALUES.has(value.toLowerCase())
      )
    );
  });
  return namesAnother ||
    namesOtherFolder(values.get('CLAUDE_CONFIG_DIR'), platform, home)
    ? 'shell'
    : 'saved';
}

export function claudeLoginOfShell(): ClaudeLogin {
  return claudeLoginIn(process.env, hostOperatingSystem(), homedir());
}
