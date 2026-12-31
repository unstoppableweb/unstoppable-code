import { promises as fs } from 'fs';
import { skillLockMigrationSettled } from './lock-file';
import { getSkillsLockFilePath } from './paths';

export type SkillLockSnapshot =
  | { state: 'ok'; entries: ReadonlyMap<string, unknown> }
  | { state: 'unreadable' };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function skillLockEntryString(
  entry: unknown,
  field: 'skillFolderHash' | 'skillPath' | 'updatedAt',
): string | null {
  if (!isObject(entry)) return null;
  const value = entry[field];
  return typeof value === 'string' ? value : null;
}

export async function readSkillLockSnapshot(): Promise<SkillLockSnapshot> {
  await skillLockMigrationSettled();
  let text: string;
  try {
    text = await fs.readFile(getSkillsLockFilePath(), 'utf8');
  } catch (error) {
    return isObject(error) && error.code === 'ENOENT'
      ? { state: 'ok', entries: new Map() }
      : { state: 'unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: 'unreadable' };
  }
  if (!isObject(parsed) || parsed.version !== 2 || !isObject(parsed.skills))
    return { state: 'unreadable' };
  return { state: 'ok', entries: new Map(Object.entries(parsed.skills)) };
}
