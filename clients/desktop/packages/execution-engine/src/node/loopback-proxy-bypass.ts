import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

const LOOPBACK_NO_PROXY_HOSTS = ['localhost', '127.0.0.1', '::1'] as const;

function noProxyKeys(
  env: Readonly<Record<string, string | undefined>>,
  platform: PlatformOperatingSystem | null,
): string[] {
  if (platform === 'win32') {
    return Object.keys(env).filter((key) => key.toLowerCase() === 'no_proxy');
  }
  return ['NO_PROXY', 'no_proxy'].filter((key) => env[key] !== undefined);
}

export interface LoopbackProxyBypassOptions {
  replaceWindowsBypassList?: boolean;
}

export function applyLoopbackProxyBypass<
  T extends Record<string, string | undefined>,
>(
  env: T,
  options: LoopbackProxyBypassOptions = {},
  platform: PlatformOperatingSystem | null = hostOperatingSystem(),
): T {
  const keys = noProxyKeys(env, platform);
  if (
    platform === 'win32' &&
    keys.length === 0 &&
    options.replaceWindowsBypassList !== true
  ) {
    return env;
  }
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string): void => {
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    entries.push(trimmed);
  };
  for (const key of keys) {
    for (const entry of (env[key] ?? '').split(',')) add(entry);
  }
  if (seen.has('*')) return env;
  for (const host of LOOPBACK_NO_PROXY_HOSTS) add(host);
  const value = entries.join(',');
  const target: Record<string, string | undefined> = env;
  if (platform === 'win32') {
    const [kept = 'NO_PROXY', ...duplicates] = keys;
    for (const key of duplicates) delete target[key];
    target[kept] = value;
  } else {
    target.NO_PROXY = value;
    target.no_proxy = value;
  }
  return env;
}
