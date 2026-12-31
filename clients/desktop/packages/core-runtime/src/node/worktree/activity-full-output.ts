import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  open,
  readlink,
  realpath,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_BYTES_MAX,
  CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_LINES_MAX,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../platform/platform-services';

export class ActivityOutputPathError extends Error {
  constructor() {
    super('outputFile must be under a temp directory');
    this.name = 'ActivityOutputPathError';
  }
}

async function tryRealpath(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

async function safeRealpath(p: string): Promise<string> {
  return (await tryRealpath(p)) ?? p;
}

async function isAbsent(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return false;
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT';
  }
}

async function realpathOfMaybeMissing(p: string): Promise<string | null> {
  const missing: string[] = [];
  let current = p;
  for (;;) {
    const real = await tryRealpath(current);
    if (real !== null) return join(real, ...missing);
    if (!(await isAbsent(current))) {
      const created = await tryRealpath(current);
      return created === null ? null : join(created, ...missing);
    }
    const parent = dirname(current);
    if (parent === current) return null;
    missing.unshift(basename(current));
    current = parent;
  }
}

function isInsideRoot(root: string, real: string): boolean {
  const rel = relative(root, real);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

export type ActivityOutputRoot = 'claude' | 'temp';

export async function resolveActivityOutputPath(
  filePath: string,
  claudeRoot: string | null,
): Promise<{ readonly path: string; readonly root: ActivityOutputRoot }> {
  const resolved = resolve(filePath);

  const real = claudeRoot ? await tryRealpath(resolved) : null;
  if (filePath.split(/[\\/]/).includes('..'))
    throw new ActivityOutputPathError();
  if (claudeRoot && real && isInsideRoot(claudeRoot, real))
    return { path: resolved, root: 'claude' };

  const allowedRoots = await Promise.all([
    safeRealpath(resolve(tmpdir())),
    safeRealpath('/tmp'),
    safeRealpath('/private/tmp'),
  ]);
  const realResolved = await realpathOfMaybeMissing(resolved);
  if (
    realResolved === null ||
    !allowedRoots.some((root) => isInsideRoot(root, realResolved))
  )
    throw new ActivityOutputPathError();
  return { path: resolved, root: 'temp' };
}

const PATH_REFUSALS: ReadonlySet<string> = new Set(['ELOOP', 'ENOTDIR']);
const ACCESS_FAILURES: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

async function leadsToFile(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isFile();
  } catch {
    return false;
  }
}

export async function readActivityOutputTail(
  filePath: string,
  host: ConfinedReadHost,
): Promise<{
  lines: string[];
  truncated: boolean;
}> {
  const opened = await openOutputFileForRead(filePath, host).catch(
    async (error: unknown) => {
      const code: unknown = Reflect.get(Object(error), 'code');
      if (
        (typeof code === 'string' && PATH_REFUSALS.has(code)) ||
        (typeof code === 'string' &&
          ACCESS_FAILURES.has(code) &&
          !(await leadsToFile(filePath))) ||
        (code === 'ENOENT' && (await realpathOfMaybeMissing(filePath)) === null)
      )
        throw new ActivityOutputPathError();
      throw error;
    },
  );
  if (opened === null) throw new ActivityOutputPathError();
  const { file, size } = opened;
  try {
    const start = Math.max(
      0,
      size - CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_BYTES_MAX,
    );
    const length = size - start;
    if (length <= 0) {
      return { lines: [], truncated: false };
    }

    const buffer = Buffer.alloc(length);
    const result = await file.read(buffer, 0, length, start);
    const content = buffer
      .subarray(0, result.bytesRead)
      .toString('utf8')
      .replace(/\r\n/g, '\n');
    const lines = content.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const cappedLines =
      lines.length > CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_LINES_MAX
        ? lines.slice(-CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_LINES_MAX)
        : lines;
    return {
      lines: cappedLines,
      truncated:
        start > 0 ||
        cappedLines.length < lines.length ||
        result.bytesRead < length,
    };
  } finally {
    await file.close();
  }
}

export interface ConfinedReadHost {
  readonly os: PlatformOperatingSystem | null;
  readonly extraRoots?: readonly string[];
}

export interface ConfinedOutputFile {
  readonly file: FileHandle;
  readonly resolved: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
}

async function staysInPlace(folder: string): Promise<boolean> {
  const uid = process.getuid?.();
  const [entry, above] = await Promise.all([
    lstat(folder),
    lstat(dirname(folder)),
  ]);
  return (
    entry.isDirectory() &&
    (entry.uid === uid || entry.uid === 0) &&
    (above.uid === uid || above.uid === 0) &&
    ((above.mode & 0o022) === 0 || (above.mode & 0o1000) !== 0)
  );
}

async function inPlaceToTop(root: string): Promise<boolean> {
  const chain: string[] = [];
  for (let at = root; dirname(at) !== at; at = dirname(at)) chain.push(at);
  return !(await Promise.all(chain.map(staysInPlace))).includes(false);
}

async function tempRoots(extra: readonly string[]): Promise<string[]> {
  const uid = process.getuid?.();
  const temp = async (root: string): Promise<string | null> => {
    const resolved = await realpath(root);
    return (await inPlaceToTop(resolved)) ? resolved : null;
  };
  const own = async (root: string): Promise<string | null> => {
    const entry = await lstat(root);
    if (entry.uid !== uid || (entry.mode & 0o022) !== 0) return null;
    const resolved = join(await realpath(dirname(root)), basename(root));
    return (await inPlaceToTop(resolved)) ? resolved : null;
  };
  const kept = (roots: (string | null)[]): string[] =>
    roots.filter((root): root is string => root !== null);
  const [temps, extras] = await Promise.all([
    Promise.all(
      [tmpdir(), '/tmp', '/private/tmp'].map((root) =>
        temp(root).catch(() => null),
      ),
    ),
    Promise.all(extra.map((root) => own(root).catch(() => null))),
  ]);
  return [...kept(temps), ...kept(extras)];
}

async function foldersHeld(root: string, parent: string): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  const top = await lstat(root);
  if (top.uid === uid && (top.mode & 0o077) === 0) return true;
  if (top.uid !== uid && top.uid !== 0) return false;
  if ((top.mode & 0o022) !== 0 && (top.mode & 0o1000) === 0) return false;
  const chain: string[] = [];
  for (let at = parent; at.length > root.length; at = dirname(at))
    chain.unshift(at);
  for (const at of chain) {
    const folder = await lstat(at);
    if (folder.uid !== uid || (folder.mode & 0o022) !== 0) return false;
    if ((folder.mode & 0o077) === 0) return true;
  }
  return true;
}

async function isGone(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return false;
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT';
  }
}

export async function openConfinedOutputFile(
  outputFile: string,
  host: ConfinedReadHost,
): Promise<ConfinedOutputFile | null> {
  if (!isAbsolute(outputFile)) return null;
  const folder = dirname(outputFile);
  const [parent, roots] = await Promise.all([
    realpath(folder),
    tempRoots(host.extraRoots ?? []),
  ]);
  const held = await Promise.all(
    roots
      .filter((root) => parent === root || parent.startsWith(root + sep))
      .map((root) => foldersHeld(root, parent)),
  );
  if (!held.includes(true)) return null;
  const resolved = join(parent, basename(outputFile));
  const entry = await lstat(resolved);
  if (!entry.isFile() || entry.uid !== process.getuid?.()) return null;
  const file = await open(
    resolved,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  let kept = false;
  try {
    const opened = await file.stat();
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      (await realpath(folder)) !== parent
    )
      return null;
    if (host.os === 'linux') {
      const link = await readlink(`/proc/self/fd/${file.fd}`);
      if (link !== resolved) {
        if (link === `${resolved} (deleted)` && (await isGone(resolved)))
          throw Object.assign(new Error(`ENOENT: ${resolved} was removed`), {
            code: 'ENOENT',
          });
        return null;
      }
    }
    kept = true;
    return {
      file,
      resolved,
      dev: opened.dev,
      ino: opened.ino,
      size: opened.size,
    };
  } finally {
    if (!kept) await file.close();
  }
}

export async function openOutputFileForRead(
  checkedPath: string,
  host: ConfinedReadHost,
): Promise<{ readonly file: FileHandle; readonly size: number } | null> {
  if (host.os === 'win32') {
    const file = await open(checkedPath, 'r');
    try {
      return { file, size: (await file.stat()).size };
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  const confined = await openConfinedOutputFile(checkedPath, host);
  return confined && { file: confined.file, size: confined.size };
}
