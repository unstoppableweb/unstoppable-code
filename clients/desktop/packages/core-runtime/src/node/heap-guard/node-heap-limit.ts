import { totalmem } from 'node:os';

/**
 * Environment variable overriding `--max-old-space-size` (in MiB) for plain
 * Node 24 processes spawned by Canopy (`core-daemon` non-SEA workers).
 */
export const NODE_MAX_OLD_SPACE_SIZE_ENV = 'CANOPY_NODE_MAX_OLD_SPACE_SIZE_MB';

/**
 * Initial old-space budget for plain Node hosts on machines with >= 16 GiB RAM.
 * Electron's compressed-pointer heap remains capped independently of this flag.
 * Smaller hosts scale to 37.5% of RAM, rounded down to 256 MiB increments and
 * floored at 2048 MiB. This is a ceiling, not a reservation or an OOM guarantee;
 * native memory and other processes still need headroom.
 */
export const DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB = 6144;

/** Floor (MiB) when scaling the automatic default on low-RAM hosts. */
export const LOW_RAM_FLOOR_NODE_MAX_OLD_SPACE_SIZE_MB = 2048;

/** Minimum accepted value (MiB) when configured via environment variable. */
export const MIN_NODE_MAX_OLD_SPACE_SIZE_MB = 512;

/** Maximum accepted value (MiB) when configured via environment variable. */
export const MAX_NODE_MAX_OLD_SPACE_SIZE_MB = 32768;

const MEBIBYTE = 1024 * 1024;
const FULL_DEFAULT_RAM_THRESHOLD_MB = 16384;
const LOW_RAM_FRACTION = 0.375;
const ROUNDING_STEP_MB = 256;

const MAX_OLD_SPACE_FLAG_PATTERN = /^--max[-_]old[-_]space[-_]size(?:=.*)?$/;

export interface ResolveNodeHeapLimitOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Override detected physical memory in bytes (primarily for tests). */
  readonly totalMemoryBytes?: number;
  /** Override env variable name (defaults to `CANOPY_NODE_MAX_OLD_SPACE_SIZE_MB`). */
  readonly envVar?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parsePositiveIntegerEnv(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Resolves the tuned `--max-old-space-size` value (in MiB) for a plain Node 24
 * host process. Honors `CANOPY_NODE_MAX_OLD_SPACE_SIZE_MB` (clamped to
 * `[512, 32768]`) when validly set, otherwise computes the RAM-aware default
 * (`6144` MiB on >= 16 GiB hosts, scaling down to `2048` MiB on smaller hosts).
 */
export function resolveNodeMaxOldSpaceSizeMb(
  options: ResolveNodeHeapLimitOptions = {},
): number {
  const env = options.env ?? process.env;
  const envKey = options.envVar ?? NODE_MAX_OLD_SPACE_SIZE_ENV;
  const envOverride = parsePositiveIntegerEnv(env[envKey]);
  if (envOverride !== null) {
    return clamp(
      envOverride,
      MIN_NODE_MAX_OLD_SPACE_SIZE_MB,
      MAX_NODE_MAX_OLD_SPACE_SIZE_MB,
    );
  }
  const memoryBytes = options.totalMemoryBytes ?? totalmem();
  if (!Number.isFinite(memoryBytes) || memoryBytes <= 0) {
    return DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB;
  }
  const totalRamMb = memoryBytes / MEBIBYTE;
  if (totalRamMb >= FULL_DEFAULT_RAM_THRESHOLD_MB) {
    return DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB;
  }
  const scaled =
    Math.floor((totalRamMb * LOW_RAM_FRACTION) / ROUNDING_STEP_MB) *
    ROUNDING_STEP_MB;
  return clamp(
    scaled,
    LOW_RAM_FLOOR_NODE_MAX_OLD_SPACE_SIZE_MB,
    DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
  );
}

/**
 * Returns true if `args` already contains an explicit `--max-old-space-size`
 * (or `--max_old_space_size`) V8 flag in either `--flag=value` or `--flag value` form.
 */
export function hasMaxOldSpaceSizeFlag(args: readonly string[]): boolean {
  return args.some((arg) => MAX_OLD_SPACE_FLAG_PATTERN.test(arg));
}

/** Formats `--max-old-space-size=<MiB>` using {@link resolveNodeMaxOldSpaceSizeMb}. */
export function nodeMaxOldSpaceSizeFlag(
  options: ResolveNodeHeapLimitOptions = {},
): string {
  return `--max-old-space-size=${resolveNodeMaxOldSpaceSizeMb(options)}`;
}

function isNodeOptionsWhitespace(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\v' ||
    ch === '\f'
  );
}

/**
 * Tokenizes a `NODE_OPTIONS` string following Node's `ParseNodeOptionsEnvVar`
 * rules: ASCII whitespace separates tokens outside double quotes, and `\`
 * escapes the following character inside double quotes.
 */
function tokenizeNodeOptions(raw: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && isNodeOptionsWhitespace(raw[index] ?? '')) {
      index += 1;
    }
    if (index >= raw.length) break;

    let token = '';
    let inQuotes = false;
    while (index < raw.length) {
      const ch = raw[index] ?? '';
      if (!inQuotes && isNodeOptionsWhitespace(ch)) {
        break;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        index += 1;
        continue;
      }
      if (inQuotes && ch === '\\' && index + 1 < raw.length) {
        token += raw[index + 1] ?? '';
        index += 2;
        continue;
      }
      token += ch;
      index += 1;
    }
    tokens.push(token);
  }
  return tokens;
}

/**
 * Returns `execArgv` with the tuned `--max-old-space-size=<MiB>` flag prepended
 * unless `execArgv` or `NODE_OPTIONS` already sets `--max-old-space-size`.
 */
export function withNodeMaxOldSpaceSize(
  execArgv: readonly string[],
  options: ResolveNodeHeapLimitOptions = {},
): string[] {
  const nodeOptions = (options.env ?? process.env).NODE_OPTIONS ?? '';
  // An explicit flag in argv or NODE_OPTIONS is the operator's choice; the CLI
  // flag would otherwise silently override NODE_OPTIONS.
  if (
    hasMaxOldSpaceSizeFlag(execArgv) ||
    hasMaxOldSpaceSizeFlag(tokenizeNodeOptions(nodeOptions))
  ) {
    return [...execArgv];
  }
  return [nodeMaxOldSpaceSizeFlag(options), ...execArgv];
}
