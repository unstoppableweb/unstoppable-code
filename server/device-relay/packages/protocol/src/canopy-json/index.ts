export const CONDUCTOR_JSON_FILE_NAME = 'conductor.json';

export const CANOPY_JSON_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function isCanopyJsonId(value: unknown): value is string {
  return typeof value === 'string' && CANOPY_JSON_ID_PATTERN.test(value);
}

export const CANOPY_JSON_REPO_ENTRY_KEYS = [
  'id',
  'name',
  'url',
  'scripts',
  'hooks',
] as const;

export interface CanopyJsonRepoEntry {
  id: string;
  name: string;
  url: string;
  scripts?: Readonly<Record<string, unknown>>;
}

export type CanopyJsonRepoEntriesFailureReason =
  | 'not-an-array'
  | 'entry-not-an-object'
  | 'invalid-id'
  | 'missing-name'
  | 'missing-url'
  | 'duplicate-id'
  | 'invalid-scripts';

export type CanopyJsonRepoEntriesResult =
  | { ok: true; repos: readonly CanopyJsonRepoEntry[] }
  | {
      ok: false;
      reason: CanopyJsonRepoEntriesFailureReason;
      index?: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readCanopyJsonRepoEntries(
  value: unknown,
): CanopyJsonRepoEntriesResult {
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'not-an-array' };
  }

  const entries: readonly unknown[] = value;
  const seenIds = new Set<string>();
  const repos: CanopyJsonRepoEntry[] = [];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isRecord(entry)) {
      return { ok: false, reason: 'entry-not-an-object', index };
    }
    const { id, name, url, scripts } = entry;
    if (!isCanopyJsonId(id)) {
      return { ok: false, reason: 'invalid-id', index };
    }
    if (typeof name !== 'string' || !name.trim()) {
      return { ok: false, reason: 'missing-name', index };
    }
    if (typeof url !== 'string' || !url.trim()) {
      return { ok: false, reason: 'missing-url', index };
    }
    if (scripts !== undefined && !isRecord(scripts)) {
      return { ok: false, reason: 'invalid-scripts', index };
    }
    if (seenIds.has(id)) {
      return { ok: false, reason: 'duplicate-id', index };
    }
    seenIds.add(id);
    repos.push({
      id,
      name: name.trim(),
      url: url.trim(),
      ...(scripts === undefined ? {} : { scripts }),
    });
  }

  return { ok: true, repos };
}
