import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { PlatformSecureFileServices } from '@canopy/core-runtime';
import { errorCode, sameNode } from '../secure-files/shared';

export type PrivateFileServices = Pick<
  PlatformSecureFileServices,
  'permissions' | 'syncDirectory'
>;

export type PrivateFileRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'read'; readonly bytes: Buffer }
  | { readonly kind: 'oversized' }
  | { readonly kind: 'refused'; readonly reason: 'denied' | 'insecure' };

export type PrivateFileCreate =
  | { readonly kind: 'created' }
  | { readonly kind: 'exists' }
  | { readonly kind: 'denied' }
  | { readonly kind: 'failed' }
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
    const privateFile = await isPrivate().catch(() => false);
    return { kind: 'refused', reason: privateFile ? 'denied' : 'insecure' };
  }
  const buffer = Buffer.alloc(maxBytes + 1);
  try {
    if (!(await isPrivate())) return { kind: 'refused', reason: 'insecure' };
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
  } catch {}
  await secureFiles.syncDirectory(directory).catch(() => undefined);
  try {
    return (await pathAbsent(path))
      ? { kind: 'failed' }
      : { kind: 'uncertain' };
  } catch {
    return { kind: 'uncertain' };
  }
}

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
