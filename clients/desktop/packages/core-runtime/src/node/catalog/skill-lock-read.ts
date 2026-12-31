/**
 * A read-only parse of `skills-lock.json` for the daemon's skill list
 * (CAN-4483). It reads text it is handed and never touches a file, so it
 * never writes, migrates or copies anything aside. Only an absent lock or a
 * clean version 2 lock is current; any other version (1 included), damaged
 * JSON or a non-object `skills` is not current, and the daemon refuses
 * instead of reading it, so Electron main reads, and migrates, in process.
 */

/** The `skills-lock.json` version this build reads and writes. */
export const SKILL_LOCK_VERSION = 2;

/** The source types Electron main's lock reader keeps an entry for. */
const ENTRY_SOURCE_TYPES: readonly string[] = ['github', 'local', 'url'];

/** A lock entry Electron main's `readLockFile` keeps, by its key. */
export interface SkillLockRow {
  readonly key: string;
  readonly sourceId: string;
  readonly skillName: string;
  readonly source: string;
  readonly sourceType: string;
  readonly installedAt: unknown;
  readonly updatedAt: unknown;
  /**
   * The source id main's reader gives the entry: the key's, unless the stored
   * entry carries its own, which its spread keeps.
   */
  readonly entrySourceId: unknown;
}

export type SkillLockRead =
  | {
      readonly state: 'current';
      /** Every stored entry, unvalidated, for its version fields. */
      readonly entries: ReadonlyMap<string, unknown>;
      /** The entries `readLockFile` keeps, in stored order. */
      readonly rows: readonly SkillLockRow[];
    }
  | { readonly state: 'not-current' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A lock entry field when it is a string, else null. */
export function skillLockEntryString(
  entry: unknown,
  field: 'skillFolderHash' | 'skillPath' | 'updatedAt',
): string | null {
  if (!isRecord(entry)) return null;
  const value = entry[field];
  return typeof value === 'string' ? value : null;
}

/** `text` is the lock's UTF-8 text, or null when the lock is absent. */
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
