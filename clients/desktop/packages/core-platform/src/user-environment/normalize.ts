import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { isHostAbsolute, searchDirectories } from '../git-read/commands';

/** At most this many PATH entries reach a child. */
export const MAX_PATH_ENTRIES = 256;
/** At most this many characters of joined PATH reach a child. */
export const MAX_PATH_LENGTH = 32 * 1024;
/** What the daemon's own env always carries on POSIX (supervision/child.ts). */
export const POSIX_SYSTEM_PATH: readonly string[] = Object.freeze([
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
]);

export function pathDelimiter(os: PlatformOperatingSystem): ';' | ':' {
  return os === 'win32' ? ';' : ':';
}

/** Whether a value is free of C0 controls and DEL. */
export function controlFree(value: string): boolean {
  return Array.from(value).every((char) => char >= ' ' && char !== '\x7f');
}

function stripTrailingSeparator(
  os: PlatformOperatingSystem,
  entry: string,
): string {
  if (os === 'win32') {
    let value = entry;
    while (/[\\/]$/.test(value) && !/^[A-Za-z]:[\\/]$/.test(value))
      value = value.slice(0, -1);
    return value;
  }
  let value = entry;
  while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  return value;
}

/**
 * [SEC] The absolute, control-free entries of a PATH, in order, without
 * duplicates (case-insensitive on Windows), capped in count and length. An
 * empty or relative entry would make libuv/execvp search the child's cwd,
 * often a user repo, so it is dropped. Windows also drops drive-relative
 * (`C:foo`), rooted-only (`\foo`) and device (`\\?\`, `\\.\`) entries, and
 * entries that carry a `;` after libuv-style unquoting.
 */
export function normalizeSearchPath(
  os: PlatformOperatingSystem,
  raw: string | readonly string[] | undefined,
): string[] {
  if (raw === undefined) return [];
  const delimiter = pathDelimiter(os);
  const candidates =
    typeof raw === 'string'
      ? searchDirectories(os, raw)
      : raw.filter((entry) => isHostAbsolute(os, entry));
  const seen = new Set<string>();
  const kept: string[] = [];
  let length = 0;
  for (const candidate of candidates) {
    if (!controlFree(candidate) || candidate.includes(delimiter)) continue;
    if (!isHostAbsolute(os, candidate)) continue;
    const entry = stripTrailingSeparator(os, candidate);
    const key = os === 'win32' ? entry.toLowerCase() : entry;
    if (seen.has(key)) continue;
    const next = length + (kept.length === 0 ? 0 : 1) + entry.length;
    if (kept.length >= MAX_PATH_ENTRIES || next > MAX_PATH_LENGTH) break;
    seen.add(key);
    kept.push(entry);
    length = next;
  }
  return kept;
}
