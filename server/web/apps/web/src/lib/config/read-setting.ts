import type { SettingName } from './env-schema';

export type EnvSource = Record<string, string | undefined>;

export function readSetting(
  name: SettingName,
  env: EnvSource = process.env,
): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}
