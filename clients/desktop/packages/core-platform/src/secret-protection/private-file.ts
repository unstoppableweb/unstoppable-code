import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { PlatformSecureFileServices } from '@canopy/core-runtime';
import { errorCode, sameNode } from '../secure-files/shared';

/*
 * Small owner-only files under an already-private POSIX folder: the server
 * key file and the protection selection (CAN-10781). Checks reuse
 * `secureFiles.permissions` and never repair: a broad mode, foreign owner,
 * symlink or second hard link is refused, not narrowed.
 */

export type PrivateFileServices = Pick<
  PlatformSecureFileServices,
  'permissions' | 'syncDirectory'
>;

export type PrivateFileRead =
  | { readonly kind: 'absent' }
  /** The caller owns `bytes` and zeroes it. */
  | { readonly kind: 'read'; readonly bytes: Buffer }
  | { readonly kind: 'oversized' }
  | { readonly kind: 'refused'; readonly reason: 'denied' | 'insecure' };

export type PrivateFileCreate =
  | { readonly kind: 'created' }
  | { readonly kind: 'exists' }
  | { readonly kind: 'denied' }
  /** Nothing was left at the path. */
  | { readonly kind: 'failed' }
  /** A partly written file may remain at the path. */
  | { readonly kind: 'uncertain' };

const deniedCode = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'EACCES' || code === 'EPERM';
};

export async function pathAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  }
}

/** A private directory, or `null` when absent. Rejects only on unexpected errors. */
export async function privateDirectory(
  path: string,
  secureFiles: PrivateFileServices,
): Promise<boolean | null> {
  if (await pathAbsent(path)) return null;
  const checked = await secureFiles.permissions({
    path,
    kind: 'directory',
    mode: 'owner-only',
    action: 'verify',
  });
  return checked.state === 'private';
}

/** Reads at most `maxBytes` from a private, singly linked regular file. */
export async function readPrivateFile(
  path: string,
  maxBytes: number,
  secureFiles: PrivateFileServices,
): Promise<PrivateFileRead> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const isPrivate = async (): Promise<boolean> =>
    (
      await secureFiles.permissions({
        path,
        kind: 'file',
        mode: 'owner-only',
        action: 'verify',
      })
    ).state === 'private';
  let handle;
  try {
    handle = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'absent' };
    if (!deniedCode(error)) return { kind: 'refused', reason: 'insecure' };
    // A wrong mode or owner is insecure, as when root can open it anyway;
    // only a private file the OS still refuses (an LSM) is denied.
    const privateFile = await isPrivate().catch(() => false);
    return { kind: 'refused', reason: privateFile ? 'denied' : 'insecure' };
  }
  const buffer = Buffer.alloc(maxBytes + 1);
  try {
    if (!(await isPrivate())) return { kind: 'refused', reason: 'insecure' };
    // The checked path must still be the node this handle reads.
    const opened = await handle.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (
      !sameNode(opened, current) ||
      !opened.isFile() ||
      opened.nlink !== BigInt(1)
    )
      return { kind: 'refused', reason: 'insecure' };
    if (opened.size > BigInt(maxBytes)) return { kind: 'oversized' };
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.byteLength - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) return { kind: 'oversized' };
    // Not `Buffer.from`: small copies come from Node's shared pool.
    const bytes = Buffer.alloc(length);
    buffer.copy(bytes, 0, 0, length);
    return { kind: 'read', bytes };
  } catch (error) {
    return {
      kind: 'refused',
      reason: deniedCode(error) ? 'denied' : 'insecure',
    };
  } finally {
    buffer.fill(0);
    await handle.close().catch(() => undefined);
  }
}

async function removeAfterFailure(
  path: string,
  directory: string,
  secureFiles: PrivateFileServices,
): Promise<PrivateFileCreate> {
  try {
    await unlink(path);
  } catch {
    // Best effort; the lstat below decides.
  }
  await secureFiles.syncDirectory(directory).catch(() => undefined);
  try {
    return (await pathAbsent(path))
      ? { kind: 'failed' }
      : { kind: 'uncertain' };
  } catch {
    return { kind: 'uncertain' };
  }
}

/**
 * Exclusive create at the final path, then write, fsync and a directory sync.
 * No link-based publication: a crash between its link and unlink would leave
 * a second hard link that every later read refuses. A failure after the
 * exclusive create removes the file where it can (CAN-10781 C6).
 */
export async function createPrivateFile(
  path: string,
  bytes: Uint8Array,
  secureFiles: PrivateFileServices,
  syncDirectory = true,
): Promise<PrivateFileCreate> {
  const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = constants;
  let handle;
  try {
    handle = await open(path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return { kind: 'exists' };
    return deniedCode(error) ? { kind: 'denied' } : { kind: 'failed' };
  }
  const directory = dirname(path);
  try {
    // The umask may have narrowed the mode; reads require exactly 0600.
    await handle.chmod(0o600);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch {
    await handle.close().catch(() => undefined);
    return removeAfterFailure(path, directory, secureFiles);
  }
  try {
    await handle.close();
    if (syncDirectory) await secureFiles.syncDirectory(directory);
  } catch {
    return removeAfterFailure(path, directory, secureFiles);
  }
  return { kind: 'created' };
}

export type PrivateFileReplace =
  | { readonly kind: 'replaced' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'uncertain' };

/** Writes a private temporary sibling, then renames it over `path`. */
export async function replacePrivateFile(
  path: string,
  bytes: Uint8Array,
  secureFiles: PrivateFileServices,
): Promise<PrivateFileReplace> {
  const directory = dirname(path);
  const temporary = join(
    directory,
    `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  const created = await createPrivateFile(temporary, bytes, secureFiles, false);
  if (created.kind === 'denied') return { kind: 'denied' };
  if (created.kind !== 'created') {
    await unlink(temporary).catch(() => undefined);
    return { kind: 'failed' };
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    return deniedCode(error) ? { kind: 'denied' } : { kind: 'failed' };
  }
  try {
    await secureFiles.syncDirectory(directory);
  } catch {
    return { kind: 'uncertain' };
  }
  return { kind: 'replaced' };
}
