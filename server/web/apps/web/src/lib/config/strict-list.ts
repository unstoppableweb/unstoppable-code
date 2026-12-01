// ---------------------------------------------------------------------------
// Strict hostname and origin lists (CAN-7958).
//
// Security-sensitive allowlists (`CANOPY_WEB_SSO_ENTRY_HOSTS`,
// `AGENTIC_CORE_DIRECT_ORIGINS`) are exact entries, never patterns. A
// malformed entry is dropped, never widens the match, and the boot check
// warns about it; unset means an empty list. Dependency-free (the schema is a
// type-only import), so modules shared with client bundles can import it.
// ---------------------------------------------------------------------------

import type { SettingName } from './env-schema';

type EnvSource = Record<string, string | undefined>;

/** The entries that parsed, and how many were dropped. */
export interface StrictList {
  readonly values: readonly string[];
  readonly dropped: number;
}

/** A bare DNS hostname: lower-case labels, no port, path or wildcard. */
const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `item` as an exact, lower-cased hostname, or null. */
export function strictHostname(item: string): string | null {
  const host = item.trim().toLowerCase();
  return HOSTNAME.test(host) ? host : null;
}

/** `item` as an exact `http(s)` origin (no path, query or credentials), or null. */
export function strictOrigin(item: string): string | null {
  const value = item.trim();
  if (!/^https?:\/\/[^/?#*@\s]+\/?$/i.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function readStrictList(
  name: SettingName,
  parse: (item: string) => string | null,
  env: EnvSource,
): StrictList {
  const values: string[] = [];
  let dropped = 0;
  for (const item of (env[name] ?? '').split(',')) {
    if (item.trim() === '') continue;
    const value = parse(item);
    if (value === null) dropped += 1;
    else if (!values.includes(value)) values.push(value);
  }
  return { values, dropped };
}

/** A comma-separated list of exact hostnames. */
export function readHostnameListSetting(
  name: SettingName,
  env: EnvSource = process.env,
): StrictList {
  return readStrictList(name, strictHostname, env);
}

/** A comma-separated list of exact `http(s)` origins. */
export function readOriginListSetting(
  name: SettingName,
  env: EnvSource = process.env,
): StrictList {
  return readStrictList(name, strictOrigin, env);
}
