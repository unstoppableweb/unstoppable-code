import * as fs from 'node:fs';
import * as path from 'node:path';

export const DAMAGED_COPY_LIMIT = 5;

export function damagedCopyPath(filePath: string, now = Date.now()): string {
  let stamp = now;
  let candidate = `${filePath}.damaged-${stamp}`;
  while (fs.existsSync(candidate)) {
    stamp += 1;
    candidate = `${filePath}.damaged-${stamp}`;
  }
  return candidate;
}

export interface DamagedCopyNames {
  readonly directory: string;
  readonly prefix: string | RegExp;
  readonly suffix?: string;
  readonly uniqueTail?: boolean;
}

export function damagedCopiesOf(
  filePath: string,
  marker = '.damaged-',
  options: Pick<DamagedCopyNames, 'suffix' | 'uniqueTail'> = {},
): DamagedCopyNames {
  return {
    directory: path.dirname(filePath),
    prefix: `${path.basename(filePath)}${marker}`,
    ...options,
  };
}

const ISO_STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function namePattern(names: DamagedCopyNames): RegExp {
  const prefix =
    typeof names.prefix === 'string'
      ? escapeRegExp(names.prefix)
      : `(?:${names.prefix.source})`;
  const stamp = `(?<stamp>${ISO_STAMP.source.slice(1, -1)}|\\d+)`;
  const tail = names.uniqueTail ? '(?:-[0-9A-Za-z]+)*' : '';
  return new RegExp(
    `^${prefix}${stamp}${tail}${escapeRegExp(names.suffix ?? '')}$`,
  );
}

function takenAt(stamp: string): number {
  const iso = ISO_STAMP.exec(stamp);
  if (!iso) return Number(stamp);
  const [year, month, day, hour, minute, second, ms] = iso.slice(1).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second, ms);
}

function resolveNames(target: string | DamagedCopyNames): DamagedCopyNames {
  return typeof target === 'string' ? damagedCopiesOf(target) : target;
}

function orderedDamagedCopies(
  names: DamagedCopyNames,
  entries: readonly fs.Dirent[],
): string[] {
  const pattern = namePattern(names);
  const copies: { name: string; takenAt: number }[] = [];
  for (const entry of entries) {
    const stamp = entry.isFile()
      ? pattern.exec(entry.name)?.groups?.stamp
      : undefined;
    if (stamp !== undefined)
      copies.push({ name: entry.name, takenAt: takenAt(stamp) });
  }
  copies.sort((a, b) => a.takenAt - b.takenAt || a.name.localeCompare(b.name));
  return copies.map((copy) => path.join(names.directory, copy.name));
}

function surplusDamagedCopies(
  names: DamagedCopyNames,
  entries: readonly fs.Dirent[],
  keep: number,
): string[] {
  const copies = orderedDamagedCopies(names, entries);
  return copies.slice(0, Math.max(0, copies.length - keep));
}

export async function newestDamagedCopy(
  names: DamagedCopyNames,
): Promise<string | undefined> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(names.directory, {
      withFileTypes: true,
    });
  } catch {
    return undefined;
  }
  const copies = orderedDamagedCopies(names, entries);
  return copies.length > 0 ? copies[copies.length - 1] : undefined;
}

export async function pruneDamagedCopies(
  target: string | DamagedCopyNames,
  keep = DAMAGED_COPY_LIMIT,
): Promise<number> {
  const names = resolveNames(target);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(names.directory, {
      withFileTypes: true,
    });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const copy of surplusDamagedCopies(names, entries, keep)) {
    try {
      await fs.promises.unlink(copy);
      removed += 1;
    } catch {}
  }
  return removed;
}

export function pruneDamagedCopiesSync(
  target: string | DamagedCopyNames,
  keep = DAMAGED_COPY_LIMIT,
): number {
  const names = resolveNames(target);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(names.directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const copy of surplusDamagedCopies(names, entries, keep)) {
    try {
      fs.unlinkSync(copy);
      removed += 1;
    } catch {}
  }
  return removed;
}
