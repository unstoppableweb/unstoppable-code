import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { isBootIdentity, readBootIdentity } from './boot-identity';
import { flushDirectorySync } from './directory-flush';
import { hostOperatingSystem } from './host-platform';

export interface RemovalCommandMark {
  readonly id: string;
  readonly pid: number | null;
  readonly bootId: string | null;
}

export interface RemovalCommandHost {
  readonly os: PlatformOperatingSystem | null;
  readonly bootId: string | null;
  readonly isGroupAbsent: (pid: number) => boolean;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isGroupAbsent(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

export function removalCommandHost(): RemovalCommandHost {
  return {
    os: hostOperatingSystem(),
    bootId: readBootIdentity(),
    isGroupAbsent,
  };
}

function isFromEarlierBoot(
  saved: string | null,
  current: string | null,
): boolean {
  return isBootIdentity(saved) && isBootIdentity(current) && saved !== current;
}

export function isRemovalCommandGone(
  mark: RemovalCommandMark,
  host: RemovalCommandHost,
): boolean {
  return (
    isFromEarlierBoot(mark.bootId, host.bootId) ||
    (mark.pid !== null &&
      (host.os === 'linux' || host.os === 'darwin') &&
      host.isGroupAbsent(mark.pid))
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

function parseMark(value: unknown): RemovalCommandMark | null {
  if (typeof value !== 'object' || value === null) return null;
  const id: unknown = Reflect.get(value, 'id');
  const pid: unknown = Reflect.get(value, 'pid');
  const bootId: unknown = Reflect.get(value, 'bootId');
  if (
    typeof id !== 'string' ||
    (bootId !== null && typeof bootId !== 'string') ||
    (pid !== null &&
      (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1))
  )
    return null;
  return { id, pid, bootId };
}

function commandFilePrefix(lockPath: string): string {
  return `${basename(lockPath, '.sqlite')}.commands-`;
}

function commandFiles(lockPath: string): string[] {
  const prefix = commandFilePrefix(lockPath);
  return readdirSync(dirname(lockPath))
    .filter((name) => name.startsWith(prefix))
    .map((name) => join(dirname(lockPath), name));
}

function bootOfFile(path: string): string | null {
  return /\.([^.]+)\.json$/.exec(basename(path))?.[1] ?? null;
}

export function removalCommandsLeft(
  lockPath: string,
  given?: RemovalCommandHost,
): boolean {
  const files = commandFiles(lockPath).filter((path) => path.endsWith('.json'));
  if (files.length === 0) return false;
  const host = given ?? removalCommandHost();
  return files.some((path) => {
    if (isFromEarlierBoot(bootOfFile(path), host.bootId)) return false;
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      if (error instanceof SyntaxError) return true;
      throw error;
    }
    if (!Array.isArray(saved)) return true;
    return saved.some((value) => {
      const mark = parseMark(value);
      return mark === null || !isRemovalCommandGone(mark, host);
    });
  });
}

export function clearRemovalCommands(lockPath: string): void {
  for (const path of commandFiles(lockPath)) rmSync(path, { force: true });
}

export interface RemovalCommand {
  started(pid: number): void;
  ended(): void;
}

export interface RemovalCommandLog {
  willStart(): RemovalCommand;
  close(): void;
}

export function openRemovalCommandLog(lockPath: string): RemovalCommandLog {
  const directory = dirname(lockPath);
  const path = join(
    directory,
    `${commandFilePrefix(lockPath)}${randomUUID()}.${readBootIdentity() ?? 'unknown'}.json`,
  );
  const marks = new Map<string, RemovalCommandMark>();
  const save = (): void => {
    const temporary = `${path}.tmp`;
    const file = openSync(temporary, 'w', 0o600);
    try {
      writeFileSync(file, JSON.stringify([...marks.values()]));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
    flushDirectorySync(directory);
  };
  return {
    willStart() {
      const bootId = readBootIdentity();
      const id = randomUUID();
      const update = (mark: RemovalCommandMark | null): void => {
        if (mark) marks.set(id, mark);
        else marks.delete(id);
        save();
      };
      try {
        update({ id, pid: null, bootId });
      } catch (error) {
        marks.delete(id);
        throw error;
      }
      return {
        started(pid) {
          update({ id, pid, bootId });
          if (
            hostOperatingSystem() !== 'win32' &&
            isGroupAbsent(pid) &&
            isProcessAlive(pid)
          )
            throw new Error(
              'A command of a removal must lead its own process group.',
            );
        },
        ended() {
          const mark = marks.get(id);
          if (!mark) return;
          if (
            mark.pid === null ||
            hostOperatingSystem() === 'win32' ||
            isGroupAbsent(mark.pid)
          )
            update(null);
        },
      };
    },
    close() {
      if (marks.size === 0) rmSync(path, { force: true });
    },
  };
}
