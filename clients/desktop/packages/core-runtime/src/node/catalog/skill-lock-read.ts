export const SKILL_LOCK_VERSION = 2;

const ENTRY_SOURCE_TYPES: readonly string[] = ['github', 'local', 'url'];

export interface SkillLockRow {
  readonly key: string;
  readonly sourceId: string;
  readonly skillName: string;
  readonly source: string;
  readonly sourceType: string;
  readonly installedAt: unknown;
  readonly updatedAt: unknown;
  readonly entrySourceId: unknown;
}

export type SkillLockRead =
  | {
      readonly state: 'current';
      readonly entries: ReadonlyMap<string, unknown>;
      readonly rows: readonly SkillLockRow[];
    }
  | { readonly state: 'not-current' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function skillLockEntryString(
  entry: unknown,
  field: 'skillFolderHash' | 'skillPath' | 'updatedAt',
): string | null {
  if (!isRecord(entry)) return null;
  const value = entry[field];
  return typeof value === 'string' ? value : null;
}

export function parseSkillLock(text: string | null): SkillLockRead {
  if (text === null) return { state: 'current', entries: new Map(), rows: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: 'not-current' };
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== SKILL_LOCK_VERSION ||
    !isRecord(parsed.skills)
  )
    return { state: 'not-current' };
  const stored = Object.entries(parsed.skills);
  const rows: SkillLockRow[] = [];
  for (const [key, entry] of stored) {
    const slash = key.lastIndexOf('/');
    if (
      slash === -1 ||
      !isRecord(entry) ||
      typeof entry.source !== 'string' ||
      typeof entry.sourceType !== 'string' ||
      !ENTRY_SOURCE_TYPES.includes(entry.sourceType)
    )
      continue;
    rows.push({
      key,
      sourceId: key.slice(0, slash),
      skillName: key.slice(slash + 1),
      source: entry.source,
      sourceType: entry.sourceType,
      installedAt: entry.installedAt,
      updatedAt: entry.updatedAt,
      entrySourceId: Object.prototype.hasOwnProperty.call(entry, 'sourceId')
        ? entry.sourceId
        : key.slice(0, slash),
    });
  }
  return { state: 'current', entries: new Map(stored), rows };
}
