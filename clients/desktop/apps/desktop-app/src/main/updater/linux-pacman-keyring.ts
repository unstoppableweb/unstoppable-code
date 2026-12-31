import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isNativeError } from 'node:util/types';
import type { LinuxPackageStatus } from '@canopy/desktop-shared/types';
import { observePacmanEntries } from './linux-manual-update';

export function pacmanKeyringFiles(
  name: string,
  keyringsDir = '/usr/share/pacman/keyrings',
): { key: string; trusted: string; revoked: string } {
  return {
    key: join(keyringsDir, `${name}.gpg`),
    trusted: join(keyringsDir, `${name}-trusted`),
    revoked: join(keyringsDir, `${name}-revoked`),
  };
}

type PacmanLockObservation =
  | { state: 'absent' | 'unknown' }
  | { state: 'present'; since: string };

function isMissing(error: unknown): boolean {
  return isNativeError(error) && 'code' in error && error.code === 'ENOENT';
}

export async function observePacmanLock(
  pacmanDir: string,
): Promise<PacmanLockObservation> {
  try {
    const lock = await lstat(join(pacmanDir, 'db.lck'));
    return { state: 'present', since: lock.mtime.toISOString() };
  } catch (error) {
    return { state: isMissing(error) ? 'absent' : 'unknown' };
  }
}

type KeyringFile =
  | { state: 'file'; size: number }
  | { state: 'missing' | 'unknown' };

async function observeKeyringFile(path: string): Promise<KeyringFile> {
  try {
    const info = await stat(path);
    return info.isFile()
      ? { state: 'file', size: info.size }
      : { state: 'missing' };
  } catch (error) {
    return { state: isMissing(error) ? 'missing' : 'unknown' };
  }
}

async function metadataSignature(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.mode}`;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function keyringSignature(
  localDir: string,
  packageName: string,
  keyringFiles: string[],
): Promise<string> {
  const paths = [localDir, ...keyringFiles];
  try {
    const entries = await readdir(localDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(`${packageName}-`))
        continue;
      const entryDir = join(localDir, entry.name);
      paths.push(entryDir, join(entryDir, 'desc'), join(entryDir, 'files'));
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const signatures = [];
  for (const path of paths.sort()) {
    signatures.push([path, await metadataSignature(path)]);
  }
  return JSON.stringify(signatures);
}

export async function readPacmanKeyringStatus({
  pacmanDir,
  keyringsDir,
  name,
  firstLock,
}: {
  pacmanDir: string;
  keyringsDir?: string;
  name: string;
  // The status read uses this same initial observation for its lock age.
  firstLock?: PacmanLockObservation;
}): Promise<LinuxPackageStatus['keyring']> {
  if ((firstLock ?? (await observePacmanLock(pacmanDir))).state !== 'absent')
    return 'unknown';
  const { key, trusted, revoked } = pacmanKeyringFiles(name, keyringsDir);
  const localDir = join(pacmanDir, 'local');
  const packageName = `${name}-keyring`;
  const keyringFiles = [key, trusted, revoked];
  let observation;
  try {
    const before = await keyringSignature(localDir, packageName, keyringFiles);
    observation = await Promise.all([
      observePacmanEntries(localDir, packageName, key.replace(/^\//, '')),
      observeKeyringFile(key),
      observeKeyringFile(trusted),
      observeKeyringFile(revoked),
    ]);
    const after = await keyringSignature(localDir, packageName, keyringFiles);
    if (
      (await observePacmanLock(pacmanDir)).state !== 'absent' ||
      before !== after
    )
      return 'unknown';
  } catch {
    return 'unknown';
  }
  const [entry, keyFile, trustedFile, revokedFile] = observation;
  if (
    entry.kind === 'unreadable' ||
    keyFile.state === 'unknown' ||
    trustedFile.state === 'unknown' ||
    revokedFile.state === 'unknown'
  )
    return 'unknown';
  return entry.versions.length === 1 &&
    keyFile.state === 'file' &&
    keyFile.size > 0 &&
    trustedFile.state === 'file' &&
    trustedFile.size > 0 &&
    revokedFile.state === 'file'
    ? 'ok'
    : 'missing';
}
