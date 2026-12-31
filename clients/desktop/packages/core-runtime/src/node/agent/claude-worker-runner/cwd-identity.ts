import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isClaudeWorkerAbsolutePath } from '../claude-worker-launch/env';
import type { ClaudeLaunchPlatform } from '../claude-worker-launch/types';
import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import { LINUX_STATX_BTIME, O_NOFOLLOW_ANY_DARWIN } from './transcript-root';

export type CwdIdentityPlatform = ClaudeLaunchPlatform;

export interface StatIdentitySnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
  readonly birthtimeNs: bigint;
  readonly size: bigint;
  /** Linux: `statx` result mask; `STATX_BTIME` proves `birthtimeNs`. */
  readonly statxMask?: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface PinnedCwdIdentity {
  readonly realPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly win32FileId?: string;
  /** Linux: `birthtimeNs` came from `statx` with `STATX_BTIME`. */
  readonly birthtimeVerified?: boolean;
  readonly platform: CwdIdentityPlatform;
}

export type PinnedCwdRefusalCode =
  | 'invalid_path'
  | 'not_directory'
  | 'reparse_or_link'
  | 'unverifiable_identity'
  | 'cwd_changed';

export class PinnedCwdError extends Error {
  constructor(
    readonly code: PinnedCwdRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'PinnedCwdError';
  }
}

export interface DirHandleLike {
  readonly fd: number;
  stat(opts: { bigint: true }): Promise<StatIdentitySnapshot>;
  close(): Promise<void>;
}

/**
 * Native Windows directory handle verified free of reparse points. The
 * adapter must open it without `FILE_SHARE_DELETE` and hold its ancestor
 * chain the same way until `close()`, so neither the directory nor any
 * ancestor can be renamed or removed while it is held and `realPath` stays
 * bound to it.
 */
export interface Win32VerifiedDirHandle {
  readonly realPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly fileId: string;
  close(): Promise<void>;
}

export interface CwdIdentityFs {
  readonly realpath: (target: string) => Promise<string>;
  readonly lstat: (target: string) => Promise<StatIdentitySnapshot>;
  readonly openDir?: (target: string, flags: number) => Promise<DirHandleLike>;
  /** Required on `win32`: opens a handle-verified non-reparse directory. */
  readonly openWin32Dir?: (target: string) => Promise<Win32VerifiedDirHandle>;
}

export interface PinnedCwdOptions {
  readonly platform: CwdIdentityPlatform;
  readonly fs?: CwdIdentityFs;
  /**
   * The host OS, from the host's `PlatformServices.os`. Required by the
   * default adapter (it serves only the host platform) and by a Linux walk
   * (the Linux open flags differ by host). Without it both fail closed.
   */
  readonly hostOs?: PlatformOperatingSystem;
}

export interface VerifiedCwdLease {
  readonly realPath: string;
  readonly identity: PinnedCwdIdentity;
  /**
   * Held open POSIX directory descriptor (`fchdir` / descriptor-bound spawn);
   * search-only (`O_PATH` on Linux, `O_SEARCH` on macOS).
   */
  readonly dirFd?: number;
  /** Linux only: `/proc/self/fd/<dirFd>` bound directly to the verified inode. */
  readonly fdPath?: string;
  /**
   * Re-checks that the path still resolves to the pinned identity. On Windows
   * the callback gets `realPath` while the verified handle is held open.
   */
  readonly recheckPath: () => Promise<boolean>;
}

/**
 * Linux `O_PATH` (same value on x64 and arm64): the walk and the target only
 * need search permission, and an `O_PATH` descriptor still supports `fstat`,
 * `fchdir` and `/proc/self/fd/<fd>` traversal. `O_DIRECTORY` / `O_NOFOLLOW`
 * differ by Linux architecture, so they come from the host's constants when
 * the injected host OS is Linux, and otherwise from the x86-64 ABI, for
 * injected adapters on another host.
 */
const LINUX_O_PATH = 0o10000000;
const LINUX_X64_O_DIRECTORY = 0o200000;
const LINUX_X64_O_NOFOLLOW = 0o400000;
const linuxPathDirFlags = (hostOs: PlatformOperatingSystem): number =>
  LINUX_O_PATH |
  (hostOs === 'linux'
    ? (fsConstants.O_DIRECTORY ?? LINUX_X64_O_DIRECTORY) |
      (fsConstants.O_NOFOLLOW ?? LINUX_X64_O_NOFOLLOW)
    : LINUX_X64_O_DIRECTORY | LINUX_X64_O_NOFOLLOW);
/**
 * macOS `O_SEARCH` (`O_EXEC | O_DIRECTORY`; Node does not export it) with
 * `O_NOFOLLOW_ANY` alone: XNU returns EINVAL when that is combined with
 * `O_NOFOLLOW`. A search-only checkout opens like `cd` allows. Darwin's own
 * values (identical on x86-64 and arm64), never the host's.
 */
const DARWIN_O_EXEC = 0x40000000;
const DARWIN_O_DIRECTORY = 0x00100000;
const DARWIN_O_NONBLOCK = 0x00000004;
const DARWIN_SEARCH_DIR_FLAGS =
  DARWIN_O_EXEC |
  DARWIN_O_DIRECTORY |
  DARWIN_O_NONBLOCK |
  O_NOFOLLOW_ANY_DARWIN;

/**
 * Default adapter. On Linux, Node's stat does not report whether the birth
 * time came from `statx`, so the default refuses Linux identities as
 * unverifiable; callers inject a statx-capable `openDir` / `lstat`. It only
 * serves the host platform: another target platform needs its own adapter.
 */
const DEFAULT_FS: CwdIdentityFs = {
  realpath: (p) => realpath(p),
  lstat: (p) => lstat(p, { bigint: true }),
  openDir: (p, flags) => open(p, flags),
};

const fsFor = (
  platform: CwdIdentityPlatform,
  fs: CwdIdentityFs | undefined,
  hostOs: PlatformOperatingSystem | undefined,
): CwdIdentityFs => {
  if (fs) return fs;
  if (hostOs === undefined || platform !== hostOs)
    throw new PinnedCwdError(
      'unverifiable_identity',
      'The default filesystem adapter only serves the host platform.',
    );
  return DEFAULT_FS;
};

const errCode = (e: unknown): unknown =>
  typeof e === 'object' && e !== null ? Reflect.get(e, 'code') : undefined;

const samePath = (p: CwdIdentityPlatform, a: string, b: string): boolean =>
  p === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

const statxBirthtime = (s: StatIdentitySnapshot): boolean =>
  typeof s.statxMask === 'number' &&
  s.statxMask >>> 0 === s.statxMask &&
  (s.statxMask & LINUX_STATX_BTIME) !== 0;

/**
 * POSIX identities need a nonzero inode and a real birth time (on Linux,
 * proven by `statx`): `(dev, ino)` alone matches a recycled inode, and the
 * legacy-stat fallback reports `ctime`. Windows identities need the file ID.
 */
const verifiableIdentity = (id: PinnedCwdIdentity): boolean => {
  if (id.platform === 'win32')
    return typeof id.win32FileId === 'string' && id.win32FileId.length > 0;
  const posixOk =
    id.win32FileId === undefined && id.ino !== 0n && id.birthtimeNs > 0n;
  return posixOk && (id.platform !== 'linux' || id.birthtimeVerified === true);
};

export function samePinnedCwdIdentity(
  a: PinnedCwdIdentity,
  b: PinnedCwdIdentity,
): boolean {
  return (
    a.platform === b.platform &&
    samePath(a.platform, a.realPath, b.realPath) &&
    verifiableIdentity(a) &&
    verifiableIdentity(b) &&
    a.win32FileId === b.win32FileId &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs
  );
}

/**
 * Opens `realPath` as a search-only directory without following links: macOS
 * opens it with `O_SEARCH | O_NOFOLLOW_ANY`; Linux walks each component
 * through `/proc/self/fd/<fd>/<seg>` as no-follow `O_PATH` directory handles.
 */
async function openPosixDirNoFollow(
  realPath: string,
  platform: 'darwin' | 'linux',
  openDir: (target: string, flags: number) => Promise<DirHandleLike>,
  hostOs: PlatformOperatingSystem | undefined,
): Promise<DirHandleLike> {
  if (platform === 'darwin') return openDir(realPath, DARWIN_SEARCH_DIR_FLAGS);
  if (hostOs === undefined)
    throw new PinnedCwdError(
      'unverifiable_identity',
      'A Linux walk needs the host OS to choose its open flags.',
    );
  const LINUX_PATH_DIR_FLAGS = linuxPathDirFlags(hostOs);
  const parts = realPath.split('/').filter((s) => s.length > 0);
  let cur = await openDir('/', LINUX_PATH_DIR_FLAGS);
  try {
    for (const part of parts) {
      if (part === '.' || part === '..') {
        throw new PinnedCwdError('invalid_path', 'Invalid canonical path.');
      }
      const next = await openDir(
        `/proc/self/fd/${cur.fd}/${part}`,
        LINUX_PATH_DIR_FLAGS,
      );
      await cur.close().catch(() => undefined);
      cur = next;
    }
    return cur;
  } catch (e) {
    await cur.close().catch(() => undefined);
    throw e;
  }
}

async function resolveWithLeaseHandle(
  cwdPath: string,
  platform: CwdIdentityPlatform,
  fsOps: CwdIdentityFs,
  hostOs: PlatformOperatingSystem | undefined,
): Promise<{
  identity: PinnedCwdIdentity;
  dirFd?: number;
  fdPath?: string;
  close: () => Promise<void>;
}> {
  if (
    typeof cwdPath !== 'string' ||
    !isClaudeWorkerAbsolutePath(platform, cwdPath)
  )
    throw new PinnedCwdError(
      'invalid_path',
      'Working directory must be absolute.',
    );

  if (platform === 'win32') {
    if (!fsOps.openWin32Dir) {
      throw new PinnedCwdError(
        'unverifiable_identity',
        'Native Windows handle-based directory verifier is required.',
      );
    }
    let winHandle: Win32VerifiedDirHandle;
    try {
      winHandle = await fsOps.openWin32Dir(cwdPath);
    } catch (e) {
      if (e instanceof PinnedCwdError) throw e;
      throw new PinnedCwdError(
        errCode(e) === 'ELOOP' ? 'reparse_or_link' : 'not_directory',
        'Cannot open verified Windows directory handle.',
      );
    }
    if (
      !winHandle.fileId ||
      !isClaudeWorkerAbsolutePath('win32', winHandle.realPath)
    ) {
      await winHandle.close().catch(() => undefined);
      throw new PinnedCwdError(
        'unverifiable_identity',
        'Windows directory handle lacks canonical path or file ID.',
      );
    }
    return {
      identity: {
        realPath: winHandle.realPath,
        dev: winHandle.dev,
        ino: winHandle.ino,
        birthtimeNs: winHandle.birthtimeNs,
        win32FileId: winHandle.fileId,
        platform: 'win32',
      },
      close: () => winHandle.close().catch(() => undefined),
    };
  }

  const realPath = await fsOps.realpath(cwdPath).catch(() => null);
  if (!realPath || !isClaudeWorkerAbsolutePath(platform, realPath))
    throw new PinnedCwdError('not_directory', 'Working directory unavailable.');
  if (!fsOps.openDir)
    throw new PinnedCwdError('unverifiable_identity', 'No openDir support.');

  let handle: DirHandleLike;
  try {
    handle = await openPosixDirNoFollow(
      realPath,
      platform,
      fsOps.openDir,
      hostOs,
    );
  } catch (e) {
    if (e instanceof PinnedCwdError) throw e;
    throw new PinnedCwdError(
      errCode(e) === 'ELOOP' ? 'reparse_or_link' : 'not_directory',
      'Cannot open canonical directory without following links.',
    );
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isDirectory() || opened.isSymbolicLink())
      throw new PinnedCwdError('not_directory', 'Not a valid directory.');
    if (
      opened.ino === 0n ||
      opened.birthtimeNs <= 0n ||
      (platform === 'linux' && !statxBirthtime(opened))
    )
      throw new PinnedCwdError(
        'unverifiable_identity',
        'Directory identity lacks an inode or verified birth time.',
      );
    const [checked, recheckReal] = await Promise.all([
      fsOps.lstat(realPath).catch(() => null),
      fsOps.realpath(realPath).catch(() => null),
    ]);
    if (
      !checked ||
      recheckReal !== realPath ||
      checked.isSymbolicLink() ||
      !checked.isDirectory() ||
      (platform === 'linux' && !statxBirthtime(checked)) ||
      checked.dev !== opened.dev ||
      checked.ino !== opened.ino ||
      checked.birthtimeNs !== opened.birthtimeNs
    )
      throw new PinnedCwdError('cwd_changed', 'Directory swapped at open.');
    return {
      identity: {
        realPath,
        dev: opened.dev,
        ino: opened.ino,
        birthtimeNs: opened.birthtimeNs,
        ...(platform === 'linux' && { birthtimeVerified: true }),
        platform,
      },
      dirFd: handle.fd,
      ...(platform === 'linux' && { fdPath: `/proc/self/fd/${handle.fd}` }),
      close: () => handle.close().catch(() => undefined),
    };
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw e;
  }
}

export async function resolvePinnedCwdIdentity(
  cwdPath: string,
  options: PinnedCwdOptions,
): Promise<PinnedCwdIdentity> {
  const lease = await resolveWithLeaseHandle(
    cwdPath,
    options.platform,
    fsFor(options.platform, options.fs, options.hostOs),
    options.hostOs,
  );
  await lease.close();
  return lease.identity;
}

/**
 * Admission pin that keeps the verified directory handle open until
 * `release()`. While it is held the kernel cannot hand the inode to another
 * directory (POSIX), and the no-`FILE_SHARE_DELETE` handle keeps the
 * directory from being renamed or removed (Windows). Launch leases are
 * checked against a held pin, so a recycled inode or a coarse birth time can
 * never make a replacement directory match.
 */
export interface HeldPinnedCwd {
  readonly identity: PinnedCwdIdentity;
  isHeld(): boolean;
  release(): Promise<void>;
}

export async function holdPinnedCwd(
  cwdPath: string,
  options: PinnedCwdOptions,
): Promise<HeldPinnedCwd> {
  const opened = await resolveWithLeaseHandle(
    cwdPath,
    options.platform,
    fsFor(options.platform, options.fs, options.hostOs),
    options.hostOs,
  );
  let released: Promise<void> | null = null;
  return {
    identity: opened.identity,
    isHeld: () => released === null,
    release: () => (released ??= opened.close()),
  };
}

/**
 * Identity-only check. Without a held pin, a match across time relies on the
 * birth time; use `withVerifiedPinnedCwd` with a held pin for launches.
 */
export async function verifyPinnedCwdIdentity(
  pinned: PinnedCwdIdentity,
  candidatePath: string,
  options: Omit<PinnedCwdOptions, 'platform'> = {},
): Promise<boolean> {
  try {
    const cur = await resolvePinnedCwdIdentity(candidatePath, {
      platform: pinned.platform,
      ...(options.fs && { fs: options.fs }),
      ...(options.hostOs !== undefined && { hostOs: options.hostOs }),
    });
    return samePinnedCwdIdentity(pinned, cur);
  } catch {
    return false;
  }
}

/**
 * Verifies `candidatePath` against a held admission pin and holds the newly
 * verified directory handle open across `run`. On POSIX, `lease.dirFd` (and
 * `lease.fdPath` on Linux) binds spawn directly to the verified directory
 * object; on Windows, the native directory handle stays open across `run`.
 * A released pin is refused.
 */
export async function withVerifiedPinnedCwd<T>(
  held: HeldPinnedCwd,
  candidatePath: string,
  run: (lease: VerifiedCwdLease) => Promise<T>,
  options: Omit<PinnedCwdOptions, 'platform'> = {},
): Promise<T> {
  if (!held.isHeld())
    throw new PinnedCwdError(
      'unverifiable_identity',
      'Checkout pin was released.',
    );
  const pinned = held.identity;
  const fsOps = fsFor(pinned.platform, options.fs, options.hostOs);
  const opened = await resolveWithLeaseHandle(
    candidatePath,
    pinned.platform,
    fsOps,
    options.hostOs,
  );
  try {
    if (!held.isHeld() || !samePinnedCwdIdentity(pinned, opened.identity))
      throw new PinnedCwdError('cwd_changed', 'Checkout directory changed.');
    return await run({
      realPath: opened.identity.realPath,
      identity: opened.identity,
      ...(opened.dirFd !== undefined && { dirFd: opened.dirFd }),
      ...(opened.fdPath !== undefined && { fdPath: opened.fdPath }),
      recheckPath: () =>
        verifyPinnedCwdIdentity(pinned, opened.identity.realPath, {
          fs: fsOps,
          ...(options.hostOs !== undefined && { hostOs: options.hostOs }),
        }),
    });
  } finally {
    await opened.close();
  }
}
