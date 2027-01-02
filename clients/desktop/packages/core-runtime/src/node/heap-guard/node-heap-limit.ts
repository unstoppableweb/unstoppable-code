import { totalmem } from 'node:os';

export const NODE_MAX_OLD_SPACE_SIZE_ENV = 'CANOPY_NODE_MAX_OLD_SPACE_SIZE_MB';

export const DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB = 6144;

export const LOW_RAM_FLOOR_NODE_MAX_OLD_SPACE_SIZE_MB = 2048;

export const MIN_NODE_MAX_OLD_SPACE_SIZE_MB = 512;

export const MAX_NODE_MAX_OLD_SPACE_SIZE_MB = 32768;

const MEBIBYTE = 1024 * 1024;
const FULL_DEFAULT_RAM_THRESHOLD_MB = 16384;
const LOW_RAM_FRACTION = 0.375;
const ROUNDING_STEP_MB = 256;

const MAX_OLD_SPACE_FLAG_PATTERN = /^--max[-_]old[-_]space[-_]size(?:=.*)?$/;

export interface ResolveNodeHeapLimitOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly totalMemoryBytes?: number;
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

export function hasMaxOldSpaceSizeFlag(args: readonly string[]): boolean {
  return args.some((arg) => MAX_OLD_SPACE_FLAG_PATTERN.test(arg));
}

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

export function withNodeMaxOldSpaceSize(
  execArgv: readonly string[],
  options: ResolveNodeHeapLimitOptions = {},
): string[] {
  const nodeOptions = (options.env ?? process.env).NODE_OPTIONS ?? '';
  if (
    hasMaxOldSpaceSizeFlag(execArgv) ||
    hasMaxOldSpaceSizeFlag(tokenizeNodeOptions(nodeOptions))
  ) {
    return [...execArgv];
  }
  return [nodeMaxOldSpaceSizeFlag(options), ...execArgv];
}
