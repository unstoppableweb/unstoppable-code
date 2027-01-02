import { getBrandEnv } from '../../brand/env';

export function harnessNativeMemoryAllowed(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = getBrandEnv(env, 'HARNESS_NATIVE_MEMORY');
  return value === '1' || value === 'true';
}

export function localMemoryEnabledFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  const value = getBrandEnv(env, 'PREF_LOCAL_MEMORY_ENABLED');
  return value === '1' || value === 'true';
}

function nativeMemorySuppressed(
  localMemoryEnabled: boolean,
  env: NodeJS.ProcessEnv,
): boolean {
  return localMemoryEnabled && !harnessNativeMemoryAllowed(env);
}

export interface ClaudeNativeMemorySettings {
  ultracode?: boolean;
  autoMemoryEnabled?: boolean;
  [k: string]: unknown;
}

export function nativeMemorySettingsOverride(
  localMemoryEnabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Pick<ClaudeNativeMemorySettings, 'autoMemoryEnabled'> {
  return nativeMemorySuppressed(localMemoryEnabled, env)
    ? { autoMemoryEnabled: false }
    : {};
}

export function claudeNativeMemoryOptions(
  localMemoryEnabled: boolean,
  baseSettings?: ClaudeNativeMemorySettings,
  env: NodeJS.ProcessEnv = process.env,
): { settings?: ClaudeNativeMemorySettings } {
  if (!nativeMemorySuppressed(localMemoryEnabled, env)) {
    return baseSettings ? { settings: baseSettings } : {};
  }
  return { settings: { ...baseSettings, autoMemoryEnabled: false } };
}

export function codexNativeMemoryThreadConfig(
  localMemoryEnabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
): { 'features.memories'?: false } {
  return nativeMemorySuppressed(localMemoryEnabled, env)
    ? { 'features.memories': false }
    : {};
}
