import { join } from 'node:path';
import {
  loadProcessGroups,
  OWNED_CHILD_FILE,
} from '../supervision/owned-child';
import {
  darwinProcessStart,
  readProcessGroupTable,
  type ProcessGroupTable,
  type ProcessGroupTableReader,
} from './process-group';

type PosixPlatform = 'darwin' | 'linux';

const START = { darwin: /^\d{1,12}$/, linux: /^\d{1,20}$/ } as const;

interface ProcessGroupReaderOptions {
  readonly os: PosixPlatform;
  readonly addonDirectory: string;
  readonly log: (message: string) => void;
  readonly load?: typeof loadProcessGroups;
  readonly fallback?: ProcessGroupTableReader;
}

function membersOf(os: PosixPlatform, value: unknown): Map<number, string> {
  if (!Array.isArray(value) || value.length % 2 !== 0)
    throw new Error('Malformed process group.');
  const members = new Map<number, string>();
  for (let index = 0; index < value.length; index += 2) {
    const pid: unknown = value[index];
    const start: unknown = value[index + 1];
    if (
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof start !== 'string' ||
      !START[os].test(start)
    )
      throw new Error('Malformed process group member.');
    members.set(
      pid,
      os === 'darwin' ? darwinProcessStart(Number(start)) : start,
    );
  }
  return members;
}

export function createProcessGroupReader(
  options: ProcessGroupReaderOptions,
): ProcessGroupTableReader {
  const { os, log } = options;
  const fallback =
    options.fallback ??
    ((): Promise<ProcessGroupTable | null> => readProcessGroupTable(os));
  let warned = false;
  const warn = (): void => {
    if (warned) return;
    warned = true;
    log('Could not read process groups directly: reading the process table.');
  };
  let read: ReturnType<typeof loadProcessGroups> | undefined;
  try {
    read = (options.load ?? loadProcessGroups)(
      os,
      join(options.addonDirectory, OWNED_CHILD_FILE),
    );
  } catch {
    warn();
  }
  const direct = (pgids: readonly number[]): ProcessGroupTable | null => {
    if (!read) return null;
    try {
      const groups = read(pgids);
      if (!Array.isArray(groups) || groups.length !== pgids.length)
        throw new Error('Malformed process groups.');
      const table = new Map(
        pgids.map((pgid, index) => [pgid, membersOf(os, groups[index])]),
      );
      const complete = [...table.values()].every((members) => members.size > 0);
      return complete ? table : null;
    } catch {
      warn();
      return null;
    }
  };
  return async (pgids) =>
    (pgids === undefined ? null : direct(pgids)) ?? (await fallback(pgids));
}
