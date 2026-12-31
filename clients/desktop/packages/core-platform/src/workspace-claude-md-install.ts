import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, open, stat } from 'node:fs/promises';
import {
  instructionFileErrorCode as errorCode,
  UnsupportedInstructionLayoutError,
} from '@canopy/core-runtime/node/workspace/instruction-files';
import { hostOperatingSystem } from './host-platform';
import { installItemFile } from './item-file-install';

function notRegularFile(): UnsupportedInstructionLayoutError {
  return new UnsupportedInstructionLayoutError(
    'CLAUDE.md must be a regular file.',
  );
}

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

export async function installWorkspaceClaudeMd(
  filePath: string,
  content: string,
  platform: ReturnType<typeof hostOperatingSystem> = hostOperatingSystem(),
): Promise<void> {
  const existing = await lstat(filePath).catch(() => null);
  if (existing !== null && !existing.isFile() && !existing.isSymbolicLink())
    throw notRegularFile();
  await replaceWorkspaceClaudeMd(filePath, content, platform);
}
