// The one trimmed-setting reader, kept apart from `env.ts` so the pure
// `lib/config` helpers that `validateEnv` calls can use it without a cycle.

import type { SettingName } from './env-schema';

export type EnvSource = Record<string, string | undefined>;

/** A setting's value, trimmed; unset and empty both read as undefined. */
export function readSetting(
  name: SettingName,
  env: EnvSource = process.env,
): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}
