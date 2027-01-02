import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import {
  lstat,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isErrnoException } from '../type-guards';

export async function canonicalizePossiblyMissingPath(
  pathValue: string,
): Promise<string> {
  let existingAncestor = resolve(pathValue);
  const missingSegments: string[] = [];
  while (true) {
    try {
      return join(await realpath(existingAncestor), ...missingSegments);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
      const parent = dirname(existingAncestor);
      if (parent === existingAncestor) return resolve(pathValue);
      missingSegments.unshift(basename(existingAncestor));
      existingAncestor = parent;
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

function checkoutOfGitdir(
  registrationEntry: string,
  gitdir: string,
): string | null {
  const dotGit = resolve(registrationEntry, gitdir.replace(/\r?\n$/, ''));
  return basename(dotGit) === '.git' ? dirname(dotGit) : null;
}

async function readRegisteredCheckout(
  registrationEntry: string,
): Promise<string | null> {
  try {
    return checkoutOfGitdir(
      registrationEntry,
      await readFile(join(registrationEntry, 'gitdir'), 'utf8'),
    );
  } catch {
    return null;
  }
}

export async function hasWorktreeRegistration(
  gitCommonDir: string,
  checkouts: readonly string[],
): Promise<boolean> {
  const registrationEntries = join(gitCommonDir, 'worktrees');
  let entries: Dirent[];
  try {
    entries = (
      await readdir(registrationEntries, { withFileTypes: true })
    ).filter((entry) => entry.isDirectory());
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  if (!entries.length) return false;
  const comparableCheckouts = await Promise.all(
    checkouts.map((checkout) => canonicalizePossiblyMissingPath(checkout)),
  );
  let found = false;
  for (const entry of entries) {
    const registrationEntry = join(registrationEntries, entry.name);
    let gitdir: string;
    try {
      gitdir = await readFile(join(registrationEntry, 'gitdir'), 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    const checkout = checkoutOfGitdir(registrationEntry, gitdir);
    if (checkout === null) continue;
    const comparable = await canonicalizePossiblyMissingPath(checkout).catch(
      () => null,
    );
    if (comparable !== null && comparableCheckouts.includes(comparable))
      found = true;
  }
  return found;
}

async function readLockReason(
  registrationEntry: string,
): Promise<string | null> {
  try {
    return await readFile(join(registrationEntry, 'locked'), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

const CLEANUP_LOCK_REASON = 'canopy: removing stale registration';

export function isRegistrationCleanupLock(reason: string): boolean {
  return reason.startsWith(CLEANUP_LOCK_REASON);
}

async function registersAbsentCheckout(
  registrationEntry: string,
  comparableCheckouts: readonly string[],
): Promise<boolean> {
  const checkout = await readRegisteredCheckout(registrationEntry);
  if (checkout === null) return false;
  const comparable = await canonicalizePossiblyMissingPath(checkout).catch(
    () => null,
  );
  return (
    comparable !== null &&
    comparableCheckouts.includes(comparable) &&
    !(await exists(checkout))
  );
}

async function lockRegistration(
  registrationEntry: string,
): Promise<{ reason: string; own: boolean } | null> {
  const reason = `${CLEANUP_LOCK_REASON} ${randomUUID()}\n`;
  try {
    await writeFile(join(registrationEntry, 'locked'), reason, { flag: 'wx' });
    return { reason, own: true };
  } catch (error) {
    if (!isErrnoException(error)) throw error;
    if (error.code === 'ENOENT') return null;
    if (error.code !== 'EEXIST') throw error;
  }
  const held = await readLockReason(registrationEntry);
  return held === null ? null : { reason: held, own: false };
}

async function restoreAside(
  aside: string,
  registrationEntry: string,
): Promise<void> {
  if (await exists(registrationEntry)) return;
  await rename(aside, registrationEntry);
}

async function removeCheckedRegistration(
  registrationEntry: string,
  checked: { dev: number; ino: number },
  lockReason: string,
  comparableCheckouts: readonly string[],
): Promise<boolean> {
  const aside = join(
    dirname(registrationEntry),
    `.canopy-removing-${basename(registrationEntry)}-${randomUUID()}`,
  );
  try {
    await rename(registrationEntry, aside);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
  let checkedEntry: boolean;
  try {
    const moved = await lstat(aside);
    checkedEntry =
      moved.dev === checked.dev &&
      moved.ino === checked.ino &&
      (await readLockReason(aside)) === lockReason &&
      (await registersAbsentCheckout(aside, comparableCheckouts));
  } catch (error) {
    await restoreAside(aside, registrationEntry).catch(() => undefined);
    throw error;
  }
  if (checkedEntry) {
    await rm(aside, { recursive: true, force: true });
    return true;
  }
  await restoreAside(aside, registrationEntry);
  return false;
}

export async function removeAbsentWorktreeRegistrations(
  gitCommonDir: string,
  checkouts: readonly string[],
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!checkouts.length) return;
  const registrationEntries = join(gitCommonDir, 'worktrees');
  let entries: Dirent[] = [];
  try {
    entries = (
      await readdir(registrationEntries, { withFileTypes: true })
    ).filter((entry) => entry.isDirectory());
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
  }
  const comparableCheckouts = entries.length
    ? (
        await Promise.all(
          checkouts.map((checkout) =>
            canonicalizePossiblyMissingPath(checkout).catch(() => null),
          ),
        )
      ).filter((checkout) => checkout !== null)
    : [];
  for (const entry of comparableCheckouts.length ? entries : []) {
    signal?.throwIfAborted();
    const registrationEntry = join(registrationEntries, entry.name);
    if (
      !(await registersAbsentCheckout(registrationEntry, comparableCheckouts))
    )
      continue;
    const lock = await lockRegistration(registrationEntry);
    if (lock === null) continue;
    const releaseOwnLock = async (): Promise<void> => {
      if (lock.own && (await readLockReason(registrationEntry)) === lock.reason)
        await rm(join(registrationEntry, 'locked'), { force: true });
    };
    try {
      const checked = await lstat(registrationEntry).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      });
      if (
        checked !== null &&
        (await registersAbsentCheckout(
          registrationEntry,
          comparableCheckouts,
        )) &&
        (await readLockReason(registrationEntry)) === lock.reason &&
        (await removeCheckedRegistration(
          registrationEntry,
          checked,
          lock.reason,
          comparableCheckouts,
        ))
      )
        continue;
    } catch (error) {
      await releaseOwnLock().catch(() => undefined);
      throw error;
    }
    await releaseOwnLock();
  }
  signal?.throwIfAborted();
}
