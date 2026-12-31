import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export interface ResolveCodexHomeOptions {
  /**
   * Process environment to inspect. When omitted, reads `process.env` and uses
   * `os.homedir()` for the default home. When explicitly supplied, uses the
   * platform home variable (`USERPROFILE` on win32, `HOME` on POSIX) from that
   * environment before falling back to `os.homedir()`.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly os?: NodeJS.Platform;
  readonly homeDir?: () => string;
}

function hasControlChars(value: string): boolean {
  return Array.from(value).some((ch) => ch < ' ' || ch === '\x7f');
}

/**
 * Look up an environment variable, case-insensitively on Windows. Returns
 * `null` when conflicting case variants disagree so callers never guess.
 */
function lookupEnv(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
  os: NodeJS.Platform,
): string | undefined | null {
  const target = os === 'win32' ? name.toUpperCase() : name;
  const values: string[] = [];
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if ((os === 'win32' ? key.toUpperCase() : key) === target) {
      values.push(value);
    }
  }
  if (values.length === 0) return undefined;
  if (new Set(values).size > 1) return null;
  return values[0];
}

/**
 * Resolve the Codex home directory from `CODEX_HOME` or the platform default
 * (`~/.codex`). Returns `null` if `CODEX_HOME` has conflicting Windows case
 * variants or contains control characters.
 */
export function resolveCodexHomeFromEnvironment(
  options: ResolveCodexHomeOptions = {},
): string | null {
  const os = options.os ?? process.platform;
  const pathImpl = os === 'win32' ? path.win32 : path.posix;
  const env = options.environment ?? process.env;

  const rawCodexHome = lookupEnv(env, 'CODEX_HOME', os);
  if (rawCodexHome === null) return null;
  const trimmed = rawCodexHome?.trim();
  if (trimmed) {
    if (hasControlChars(trimmed)) return null;
    return trimmed;
  }

  let home: string | undefined;
  if (options.homeDir) {
    home = options.homeDir();
  } else if (options.environment !== undefined) {
    const envHome = lookupEnv(env, os === 'win32' ? 'USERPROFILE' : 'HOME', os);
    if (envHome === null) return null;
    const trimmedHome = envHome?.trim();
    if (trimmedHome && !hasControlChars(trimmedHome)) {
      home = trimmedHome;
    }
  }
  return pathImpl.join(home ?? homedir(), '.codex');
}

/** Strip Windows `\\?\` extended-length prefixes so native realpath matches ordinary paths. */
function stripWin32ExtendedPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) {
    return `\\\\${value.slice(8)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) {
    return value.slice(4);
  }
  return value;
}

/**
 * Resolve symlinks on `resolved` when it exists, or on its nearest existing
 * ancestor when the leaf directory has not been created yet (for example,
 * `/var/folders/...` -> `/private/var/folders/...` on macOS).
 */
async function realpathWithExistingAncestor(
  resolved: string,
  pathImpl: path.PlatformPath,
): Promise<string> {
  try {
    return await realpath(resolved);
  } catch {
    const suffix: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = pathImpl.dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(pathImpl.basename(current));
      current = parent;
      try {
        return pathImpl.join(await realpath(current), ...suffix);
      } catch {
        // Walk up until an existing ancestor is found.
      }
    }
  }
}

/**
 * Canonicalize a Codex home path so both desktop main and core-daemon produce
 * the same comparable string across symlinks, trailing slashes, slash styles,
 * and Windows case-insensitivity.
 */
export async function canonicalizeCodexHomePath(
  rawPath: string,
  os: NodeJS.Platform = process.platform,
): Promise<string> {
  const pathImpl = os === 'win32' ? path.win32 : path.posix;
  const cleanedInput =
    os === 'win32' ? stripWin32ExtendedPrefix(rawPath) : rawPath;
  const resolved = pathImpl.resolve(cleanedInput);
  let canonical = resolved;
  if (os === process.platform) {
    canonical = await realpathWithExistingAncestor(resolved, pathImpl);
    if (os === 'win32') {
      canonical = stripWin32ExtendedPrefix(canonical);
    }
  }
  const normalized = pathImpl.normalize(canonical);
  const parsed = pathImpl.parse(normalized);
  const stripped =
    normalized.length > parsed.root.length &&
    (os === 'win32'
      ? normalized.endsWith('/') || normalized.endsWith('\\')
      : normalized.endsWith('/'))
      ? normalized.slice(0, -1)
      : normalized;
  return os === 'win32' ? stripped.toLowerCase() : stripped;
}

/**
 * Compute the 64-character lowercase hex SHA-256 fingerprint of a canonicalized
 * Codex home path. Sent across IPC instead of a raw host filesystem path so
 * core-daemon can verify it serves the same Codex home as Electron main.
 */
export async function hashCodexHomePath(
  rawPath: string,
  os: NodeJS.Platform = process.platform,
): Promise<string> {
  return createHash('sha256')
    .update(await canonicalizeCodexHomePath(rawPath, os))
    .digest('hex');
}
