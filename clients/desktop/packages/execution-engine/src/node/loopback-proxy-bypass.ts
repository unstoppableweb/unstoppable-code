import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';

/**
 * Loopback must never go through a proxy (CAN-9084). Harnesses reach the
 * app's own loopback services (the model gateway proxy, MCP proxies) over
 * plain HTTP. Codex's HTTP client applies the system proxy to every request,
 * including `http://127.0.0.1`, unless `NO_PROXY` matches: on Windows it reads
 * the registry proxy, and the registry's usual `<local>` and `127.*` bypass
 * entries do not match an IP literal; on macOS it ignores the system bypass
 * list entirely. A proxy, VPN or security app with a short timeout then cuts
 * every long model stream at the same point.
 */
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
  /**
   * Windows: set `NO_PROXY` even when the user has none. A Windows `NO_PROXY`
   * replaces the registry bypass list for tools that read both, so only the
   * Codex spawn opts in; every other child keeps the registry list.
   */
  replaceWindowsBypassList?: boolean;
}

/**
 * Add the loopback hosts to `env`'s `NO_PROXY`, in place, keeping every entry
 * the user set. Callers pass an environment object they own, never a shared
 * or cached one. On POSIX both spellings get the merged list; on Windows,
 * where the names are one variable, the existing key keeps its spelling. A
 * `*` entry already bypasses everything and is left alone.
 *
 * Known limit: for the Codex spawn on Windows, with a system proxy and no
 * `NO_PROXY` of the user's own, the hosts listed only in the registry go
 * through that proxy from Codex and the commands it runs, which inherit
 * this environment.
 */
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
