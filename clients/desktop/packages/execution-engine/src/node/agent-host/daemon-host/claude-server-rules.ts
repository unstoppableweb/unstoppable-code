import { readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { readClaudeSettingsFileSync } from './claude-settings-file-sync';
import { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';

const isAbsent = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes(String(Reflect.get(Object(error), 'code')));

function ifThere<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch (error) {
    if (isAbsent(error)) return otherwise;
    throw error;
  }
}

interface ClaudeRulePlaces {
  readonly files: readonly string[];
  readonly folder: string;
  readonly configDirs: readonly string[];
  readonly environments: readonly Readonly<
    Record<string, string | undefined>
  >[];
  readonly platform: PlatformOperatingSystem | null;
}

export function rulesNameServersByText({
  files,
  folder,
  configDirs,
  environments,
  platform,
}: ClaudeRulePlaces): boolean {
  if (
    platform === 'win32' ||
    environments.some(
      ({ CLAUDE_CODE_MANAGED_SETTINGS_PATH: elsewhere }) =>
        elsewhere !== undefined,
    )
  )
    return true;
  try {
    const inFolder = ifThere(() => readdirSync(folder), []);
    return (
      configDirs.some((dir) =>
        ifThere(
          () => !!statSync(path.join(dir, 'state', 'hybrid-settings.json')),
          false,
        ),
      ) ||
      [...files, ...inFolder.map((name) => path.join(folder, name))].some(
        (file) =>
          /serverCommand|serverUrl|policyHelper/.test(
            ifThere<string>(
              () => readClaudeSettingsFileSync(file).toString('latin1'),
              '',
            )
              .split('\0')
              .join(''),
          ),
      )
    );
  } catch (error) {
    if (error instanceof ClaudeSettingsFileRefusedError) throw error;
    return true;
  }
}
