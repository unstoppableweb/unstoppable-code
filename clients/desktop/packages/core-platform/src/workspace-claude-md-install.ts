import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, open, stat } from 'node:fs/promises';
import {
  instructionFileErrorCode as errorCode,
  UnsupportedInstructionLayoutError,
} from '@canopy/core-runtime/node/workspace/instruction-files';
import { hostOperatingSystem } from './host-platform';
import { installItemFile } from './item-file-install';

/** Why a CLAUDE.md that is no regular file is refused. */
function notRegularFile(): UnsupportedInstructionLayoutError {
  return new UnsupportedInstructionLayoutError(
    'CLAUDE.md must be a regular file.',
  );
}

/**
 * Replaces an existing workspace CLAUDE.md (CAN-4735). It is opened
 * write-only first, as the in-place write did, and not checked with
 * `fs.access`, which ignores Windows ACLs; an edit the user may not make is
 * refused with that write's error before anything is written. On Windows
 * the file is written in place through that handle, as develop did, so it
 * keeps its ACL and a hard-linked AGENTS.md sees the new text, but only
 * when the path still names the opened file and isn't a symbolic link;
 * otherwise, and off Windows, a synced sibling is renamed over it and its
 * folder flushed, with the write check repeated just before the rename. A
 * missing file is installed as a new one.
 */
export async function replaceWorkspaceClaudeMd(
  filePath: string,
  content: string,
  platform: ReturnType<typeof hostOperatingSystem> = hostOperatingSystem(),
): Promise<void> {
  const handle = await openForWriteOrMissing(filePath);
  if (handle !== null) {
    try {
      if (platform === 'win32' && (await isFileAtPath(handle, filePath))) {
        await handle.writeFile(content, 'utf8');
        await handle.truncate(Buffer.byteLength(content, 'utf8'));
        await handle.sync();
        return;
      }
    } finally {
      await handle.close();
    }
  }
  // Before every rename attempt the file is checked again: it must still be
  // writable and the file the install copied mode and owner from. A change
  // after the last check isn't detectable on POSIX.
  await installItemFile(
    filePath,
    content,
    'default',
    undefined,
    async (replaced): Promise<void> => {
      await (await openForWriteOrMissing(filePath))?.close();
      const now = await stat(filePath).catch((error: unknown) => {
        if (errorCode(error) === 'ENOENT') return null;
        throw error;
      });
      if (!isSameFile(now, replaced))
        throw Object.assign(
          new Error('CLAUDE.md changed while it was being saved; save again.'),
          { code: 'EAGAIN' },
        );
    },
  );
}

/** The same file with the same mode and owner, or both missing. */
function isSameFile(a: Stats | null, b: Stats | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid
  );
}

/**
 * Opens CLAUDE.md write-only without blocking on non-regular files (such as a
 * FIFO with no reader), and validates that the opened descriptor is a regular
 * file before returning it; returns null when it is missing.
 */
async function openForWriteOrMissing(
  filePath: string,
): Promise<FileHandle | null> {
  const flags = constants.O_WRONLY | (constants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === 'ENOENT') return null;
    if (code === 'ENXIO' || code === 'EOPNOTSUPP' || code === 'EISDIR')
      throw notRegularFile();
    throw error;
  }
  let stats: Stats;
  try {
    stats = await handle.stat();
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  if (!stats.isFile()) {
    await handle.close().catch(() => undefined);
    throw notRegularFile();
  }
  return handle;
}

/**
 * Whether the path is the opened file itself, not a symbolic link and not
 * another file put there since the open (CAN-4735). A link swapped in after
 * the check is never written through: writes go to the opened file.
 */
async function isFileAtPath(
  handle: FileHandle,
  filePath: string,
): Promise<boolean> {
  const [atPath, opened] = await Promise.all([
    lstat(filePath, { bigint: true }).catch(() => null),
    handle.stat({ bigint: true }),
  ]);
  return (
    atPath !== null &&
    !atPath.isSymbolicLink() &&
    atPath.dev === opened.dev &&
    atPath.ino === opened.ino
  );
}

/** Saves a workspace CLAUDE.md over the old one; non-regular entries are refused. */
export async function installWorkspaceClaudeMd(
  filePath: string,
  content: string,
  platform: ReturnType<typeof hostOperatingSystem> = hostOperatingSystem(),
): Promise<void> {
  // A rename can't replace a folder, and non-regular entries (FIFOs, sockets,
  // device nodes) are refused as a repository's are refused. Symbolic links
  // proceed to openForWriteOrMissing, which opens nonblocking and checks the
  // opened descriptor is a regular file.
  const existing = await lstat(filePath).catch(() => null);
  if (existing !== null && !existing.isFile() && !existing.isSymbolicLink())
    throw notRegularFile();
  await replaceWorkspaceClaudeMd(filePath, content, platform);
}
