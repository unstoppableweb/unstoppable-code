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

/**
 * A background task's output file read by path (`activity:read-full-output`,
 * CAN-8398): the path checks and the tail read Electron main and core-daemon
 * share, so both answer the same lines for the same file.
 */

/** Refused: the path is not under a folder this read may open. */
export class ActivityOutputPathError extends Error {
  constructor() {
    super('outputFile must be under a temp directory');
    this.name = 'ActivityOutputPathError';
  }
}

/**
 * The real path, or null for a missing file or a link that leads nowhere.
 * Resolved as the system opens it: the JavaScript resolver collapses `..` in
 * a link's target as text, past a link before it (CAN-9017).
 */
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

/** Whether nothing at all is at `p`, not even a link (CAN-10368). */
async function isAbsent(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return false;
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT';
  }
}

/**
 * The real path of a file that may not exist yet (CAN-10368): its nearest
 * existing folder resolved, with the missing rest appended as written. A
 * missing file keeps its folder's links resolved, so a temp folder reached
 * through a link (macOS's /var/folders/.../T under /private/var) still
 * compares under the resolved roots. Null when something on the path exists
 * but won't resolve (a link that leads nowhere, a loop, a folder it can't
 * read): where it would lead is unproven.
 */
async function realpathOfMaybeMissing(p: string): Promise<string | null> {
  const missing: string[] = [];
  let current = p;
  for (;;) {
    const real = await tryRealpath(current);
    if (real !== null) return join(real, ...missing);
    if (!(await isAbsent(current))) {
      // Created between the two looks (a task starting its output): resolve
      // it now. Still unresolved, it leads nowhere.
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

/** Which folder admitted an output path. */
export type ActivityOutputRoot = 'claude' | 'temp';

/**
 * The resolved path to open, or `ActivityOutputPathError`. A path resolves
 * under this process's temp folders (`os.tmpdir()`, `/tmp`, `/private/tmp`),
 * or under `claudeRoot` when the caller passes one: Electron main passes its
 * `CLAUDE_CODE_TMPDIR` folder for this computer's own window only. The daemon
 * passes none and takes no flag from its caller, so a request can't widen
 * what it reads.
 */
export async function resolveActivityOutputPath(
  filePath: string,
  claudeRoot: string | null,
): Promise<{ readonly path: string; readonly root: ActivityOutputRoot }> {
  const resolved = resolve(filePath);

  const real = claudeRoot ? await tryRealpath(resolved) : null;
  // The poller opens the path as written, where `..` follows a link's target
  // rather than the checked path, so no root takes one (CAN-10368: the temp
  // folders too, now that a missing file is checked by its real folder).
  if (filePath.split(/[\\/]/).includes('..'))
    throw new ActivityOutputPathError();
  if (claudeRoot && real && isInsideRoot(claudeRoot, real))
    return { path: resolved, root: 'claude' };

  // On macOS /tmp is a symlink to /private/tmp, but os.tmpdir() returns
  // /var/folders/.../T/ — a completely different directory.  Allow both.
  const allowedRoots = await Promise.all([
    safeRealpath(resolve(tmpdir())),
    safeRealpath('/tmp'),
    safeRealpath('/private/tmp'),
  ]);
  // A missing file is compared by its real folder (CAN-10368); one behind a
  // link that leads nowhere is refused.
  const realResolved = await realpathOfMaybeMissing(resolved);
  if (
    realResolved === null ||
    !allowedRoots.some((root) => isInsideRoot(root, realResolved))
  )
    throw new ActivityOutputPathError();
  return { path: resolved, root: 'temp' };
}

/**
 * Open failures that mean the path isn't the one checked (CAN-10386). A
 * folder this process can't enter also fails EACCES or EPERM, but so does a
 * file of this user's it can't read, which is an ordinary failed read; only
 * when the path no longer leads to a regular file is either a refusal.
 */
const PATH_REFUSALS: ReadonlySet<string> = new Set(['ELOOP', 'ENOTDIR']);
const ACCESS_FAILURES: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

async function leadsToFile(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * The newest lines of `filePath`: its last 1 MiB, at most 5,000 lines, with
 * CRLF read as LF. `truncated` when anything earlier was left out. The file
 * opens only inside a root, as the file checked (CAN-10386; the host's
 * `extraRoots` as resolveActivityOutputPath's Claude root); one it refuses is
 * `ActivityOutputPathError`, as is one whose path stops being the one
 * checked before the open, and a missing one rejects as before.
 */
export async function readActivityOutputTail(
  filePath: string,
  host: ConfinedReadHost,
): Promise<{
  lines: string[];
  truncated: boolean;
}> {
  const opened = await openOutputFileForRead(filePath, host).catch(
    async (error: unknown) => {
      // The path stopped being the one checked between its check and its
      // open: the file became a link (which O_NOFOLLOW refuses), or a folder
      // on it became a link that leads nowhere, a file, or one this process
      // can't enter. Each is the same refusal (CAN-10386). A file or folder
      // that's just gone rejects as before, as does any other failure.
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

/*
 * A background task's output file opened only inside a root, as the file
 * checked (CAN-8752, shared since CAN-10386). The by-id read, the full-output
 * read (Electron main and core-daemon) and the output poller all open through
 * it, so a folder or file swapped for a link after a path check is never
 * followed: the folders from the root down can't be swapped by anyone else,
 * the file opens without following a link, and the open file must be the one
 * checked.
 */

/**
 * What the host tells the confined open: its operating system, from the
 * platform boundary (`hostOperatingSystem()`), and the output roots this
 * computer itself names beyond the temp folders (CAN-9017).
 */
export interface ConfinedReadHost {
  readonly os: PlatformOperatingSystem | null;
  readonly extraRoots?: readonly string[];
}

/** The opened file, its real path, and its identity and size at the open. */
export interface ConfinedOutputFile {
  readonly file: FileHandle;
  readonly resolved: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
}

/**
 * Only this user or the system can rename `folder` in its parent: the
 * parent is theirs and not writable by others, or sticky, and `folder` is
 * theirs too (a sticky folder's entries can be renamed by their owner).
 * Known limit (CAN-10386): this reads owners and mode bits only. A macOS
 * ACL granting another account delete or add rights on a folder isn't seen;
 * Node can't read ACLs, and a reader that opens each folder relative to the
 * last, as the owned-child addon does on Windows, would close it.
 */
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

/**
 * `root` and every folder above it, to the filesystem's root, stay in place
 * (CAN-10386), so none on the way to a root can be swapped while the file
 * opens: a custom temp folder or Claude folder below a folder others can
 * rename entries in is no root.
 */
async function inPlaceToTop(root: string): Promise<boolean> {
  const chain: string[] = [];
  for (let at = root; dirname(at) !== at; at = dirname(at)) chain.push(at);
  return !(await Promise.all(chain.map(staysInPlace))).includes(false);
}

/**
 * The temp folders, resolved, and each extra root that is this user's own
 * folder rather than a link and not writable by others, as named below its
 * resolved parent; each stays in place from the filesystem's root down.
 */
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

/**
 * From the root down to `parent`, every folder is this user's and not
 * writable by its group or others, until one only this user can enter (the
 * root itself, as `claude-<uid>`, or a folder below it). So none can be
 * swapped between the check and the open. Without owners, as on Windows,
 * nothing is read (CAN-9163).
 */
async function foldersHeld(root: string, parent: string): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  const top = await lstat(root);
  if (top.uid === uid && (top.mode & 0o077) === 0) return true;
  // The root itself keeps its entries in place: this user's or the
  // system's, and not writable by others unless sticky (CAN-10386). A file
  // directly in it has no folder below to check.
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

/** Nothing at all is at `p` any more, not even a link. */
async function isGone(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return false;
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT';
  }
}

/**
 * `outputFile` opened `O_NOFOLLOW | O_NONBLOCK` as the regular file checked
 * (device and inode), with its folder resolving inside a root (the temp
 * folders, or an `extraRoots` folder this computer itself names, CAN-9017)
 * and held from that root down. Null for anything else; a file or folder
 * that's gone or a link (ENOENT, ENOTDIR, ELOOP) rejects. The caller closes
 * the file.
 */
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
  // Any root holding the folder will do: a broader temp folder doesn't shadow
  // a Claude folder inside it that holds the file on its own and is kept in
  // place from that temp folder down (CAN-10386).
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
    // Where the open file really is, even through a swap and back.
    if (host.os === 'linux') {
      const link = await readlink(`/proc/self/fd/${file.fd}`);
      if (link !== resolved) {
        // Removed since the open, Linux names it "<path> (deleted)": a file
        // that's simply gone, an ordinary failed read (CAN-10386).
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

/**
 * The output file to read on this host: confined as above where the host has
 * owners, and opened by its checked path on Windows, which has none, until
 * the owned-child addon's confined reads can serve offsets (CAN-10386 known
 * limit). Null when the confined open refuses the file.
 */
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
