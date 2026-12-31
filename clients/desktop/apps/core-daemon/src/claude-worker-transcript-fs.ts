import {
  close as closeFd,
  constants as fsConstants,
  read as readFd,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import {
  loadTranscriptFs,
  type TranscriptFsCalls,
} from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { ClaudeWorkerRunnerOptions } from '@canopy/core-runtime/node/agent/claude-worker-runner';
import type {
  TranscriptFileHandle,
  TranscriptFileStat,
  TranscriptReadFs,
  Win32VerifiedTranscriptReadDirHandle,
} from '@canopy/core-runtime/node/agent/claude-worker-runner/transcript-read';
import type { TranscriptRootFs } from '@canopy/core-runtime/node/agent/claude-worker-runner/transcript-root';
import type { ConfinedWindowResult } from '@canopy/core-runtime/node/bounded-file-reader';

/**
 * CAN-9909: the native ports #14856's pinned transcript reader needs, built
 * from the owned-child addon beside the daemon.
 *
 * Darwin and Linux: every directory entry below the pinned root is opened
 * with openat(2) relative to its parent's held descriptor and re-proved with
 * fstatat(2) (AT_SYMLINK_NOFOLLOW). Every identity stat is native: Linux uses
 * statx(2) and reports `statxMask`, so a kernel or file system that returns
 * no birth time fails the reader closed instead of passing ctime off as one.
 * Only the root itself (and, on Linux, its `/proc/self/fd` walk) is opened by
 * path, exactly as the reader's default ports do.
 *
 * Windows: the root is identified through a handle whose final path must be
 * exactly the resolved root (never a reparse point), and the transcript is
 * read below a root handle whose identity stamp must still match, walking one
 * name at a time with FILE_OPEN_REPARSE_POINT (the W5 confined reader's walk).
 *
 * When the addon or one of its calls is missing, the daemon passes no ports
 * and the reader fails closed (no transcript, no transcript usage). It never
 * falls back to a path-based reader.
 */
export type ClaudeWorkerTranscriptFs = NonNullable<
  ClaudeWorkerRunnerOptions['transcriptFs']
>;

const { S_IFMT, S_IFDIR, S_IFLNK, S_IFREG } = fsConstants;
// FILETIME (100 ns since 1601) of the Unix epoch.
const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;

function invalid(): Error {
  return Object.assign(new Error('Transcript file-system result is invalid.'), {
    code: 'EIO',
  });
}

function bigintField(value: object, key: string): bigint {
  const field: unknown = Reflect.get(value, key);
  if (typeof field !== 'bigint' || field < 0n) throw invalid();
  return field;
}

function uint32Field(value: object, key: string): number {
  const field: unknown = Reflect.get(value, key);
  if (typeof field !== 'number' || field >>> 0 !== field) throw invalid();
  return field;
}

/** One native stat result, checked, with Node-style kind predicates. */
export function parseTranscriptStat(
  value: unknown,
  os: 'darwin' | 'linux',
): TranscriptFileStat {
  if (typeof value !== 'object' || value === null) throw invalid();
  const mode = uint32Field(value, 'mode');
  const kind = mode & S_IFMT;
  return {
    dev: bigintField(value, 'dev'),
    ino: bigintField(value, 'ino'),
    nlink: bigintField(value, 'nlink'),
    size: bigintField(value, 'size'),
    birthtimeNs: bigintField(value, 'birthtimeNs'),
    ...(os === 'linux' && { statxMask: uint32Field(value, 'statxMask') }),
    isDirectory: () => kind === S_IFDIR,
    isSymbolicLink: () => kind === S_IFLNK,
    isFile: () => kind === S_IFREG,
  };
}

function descriptor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw invalid();
  return value;
}

function posixPorts(
  calls: Extract<TranscriptFsCalls, { os: 'darwin' | 'linux' }>,
): ClaudeWorkerTranscriptFs {
  const { os } = calls;
  const statFd = async (fd: number): Promise<TranscriptFileStat> =>
    parseTranscriptStat(await calls.fstat(fd), os);

  // A descriptor the addon opened with openat(2); closed exactly once.
  const fromDescriptor = (fd: number): TranscriptFileHandle => {
    let closing: Promise<void> | undefined;
    return {
      fd,
      stat: () => statFd(fd),
      read: (buffer, offset, length, position) =>
        new Promise((resolve, reject) => {
          readFd(fd, buffer, offset, length, position, (error, bytesRead) => {
            if (error) reject(error);
            else resolve({ bytesRead });
          });
        }),
      close: () =>
        (closing ??= new Promise<void>((resolve, reject) => {
          closeFd(fd, (error) => {
            if (error) reject(error);
            else resolve();
          });
        })),
    };
  };

  // The pinned root (and Linux's `/proc/self/fd` walk) opened by path, as
  // the reader's default ports open it; its identity stat is native.
  const openPath = async (
    path: string,
    flags: number,
  ): Promise<TranscriptFileHandle> => {
    const handle = await open(path, flags);
    const fd = handle.fd;
    return {
      fd,
      stat: () => statFd(fd),
      read: async (buffer, offset, length, position) => {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          length,
          position,
        );
        return { bytesRead };
      },
      close: () => handle.close(),
    };
  };

  const rootFs: TranscriptRootFs = {
    realpath: (path) => realpath(path),
    lstat: async (path) => parseTranscriptStat(await calls.lstat(path), os),
    openDir: openPath,
  };
  const readFs: TranscriptReadFs = {
    open: openPath,
    openAt: async (dirFd, name, flags) =>
      fromDescriptor(descriptor(await calls.openAt(dirFd, name, flags))),
    statAt: async (dirFd, name) =>
      parseTranscriptStat(await calls.statAt(dirFd, name), os),
  };
  return { rootFs, readFs };
}

/** One native windowed read result, checked. */
export function parseTranscriptWindow(value: unknown): ConfinedWindowResult {
  if (typeof value !== 'object' || value === null)
    return { state: 'unreadable', reason: 'io' };
  const state: unknown = Reflect.get(value, 'state');
  if (state === 'present') {
    const bytes: unknown = Reflect.get(value, 'bytes');
    const fileSize: unknown = Reflect.get(value, 'fileSize');
    const truncated: unknown = Reflect.get(value, 'truncated');
    const revision: unknown = Reflect.get(value, 'revision');
    if (
      !(bytes instanceof Uint8Array) ||
      typeof fileSize !== 'number' ||
      !Number.isSafeInteger(fileSize) ||
      typeof truncated !== 'boolean' ||
      !(revision instanceof Uint8Array)
    )
      return { state: 'unreadable', reason: 'io' };
    return {
      state: 'present',
      bytes,
      fileSize,
      truncated,
      revision: Buffer.from(revision).toString('hex'),
    };
  }
  if (state === 'unreadable') {
    const reason: unknown = Reflect.get(value, 'reason');
    return {
      state: 'unreadable',
      reason: reason === 'unsafe-path' || reason === 'not-file' ? reason : 'io',
    };
  }
  if (
    state === 'absent' ||
    state === 'root-changed' ||
    state === 'root-unavailable' ||
    state === 'too-large'
  )
    return { state };
  return { state: 'unreadable', reason: 'io' };
}

interface WindowsRootIdentity {
  readonly stamp: Buffer;
  readonly volume: bigint;
  readonly index: bigint;
  readonly created: bigint;
}

function parseRootIdentity(value: unknown): WindowsRootIdentity {
  if (typeof value !== 'object' || value === null) throw invalid();
  const state: unknown = Reflect.get(value, 'state');
  if (state !== 'present') {
    throw Object.assign(new Error('Transcript root is unavailable.'), {
      code: state === 'root-changed' ? 'root-changed' : 'root-unavailable',
    });
  }
  const stamp: unknown = Reflect.get(value, 'stamp');
  const created: unknown = Reflect.get(value, 'created');
  if (!Buffer.isBuffer(stamp) || stamp.length === 0) throw invalid();
  if (typeof created !== 'bigint') throw invalid();
  return {
    stamp: Buffer.from(stamp),
    volume: bigintField(value, 'volume'),
    index: bigintField(value, 'index'),
    created,
  };
}

function windowsPorts(
  calls: Extract<TranscriptFsCalls, { os: 'win32' }>,
): ClaudeWorkerTranscriptFs {
  const openWin32Dir = async (
    target: string,
  ): Promise<Win32VerifiedTranscriptReadDirHandle> => {
    // The native identity call opens this exact final path and refuses a
    // reparse point, so the realpath result is checked, not trusted.
    const realPath = await realpath(target);
    const identity = parseRootIdentity(await calls.rootIdentity(realPath));
    const sinceEpoch = (identity.created - FILETIME_UNIX_EPOCH) * 100n;
    return {
      realPath,
      fileId: identity.stamp.toString('hex'),
      dev: identity.volume,
      ino: identity.index,
      birthtimeNs: sinceEpoch > 0n ? sinceEpoch : 0n,
      close: () => Promise.resolve(),
      readRelativeFile: async (segments, maxBytes) =>
        parseTranscriptWindow(
          await calls.readWindow(
            realPath,
            Array.from(segments),
            maxBytes,
            identity.stamp,
          ),
        ),
    };
  };
  return {
    rootFs: {
      realpath: (path) => realpath(path),
      lstat: unsupportedLstat,
      openWin32Dir,
    },
    readFs: { openWin32Dir },
  };
}

// Windows pins through openWin32Dir only; the reader never lstats there.
function unsupportedLstat(): Promise<never> {
  return Promise.reject(invalid());
}

/** The transcript ports over already loaded addon calls. */
export function createClaudeWorkerTranscriptFs(
  calls: TranscriptFsCalls,
): ClaudeWorkerTranscriptFs {
  return calls.os === 'win32' ? windowsPorts(calls) : posixPorts(calls);
}

/**
 * Loads the ports from the owned-child addon beside the daemon, or returns
 * `undefined` (the reader then fails closed) when there is no addon or it
 * lacks the transcript calls.
 */
export function loadClaudeWorkerTranscriptFs(
  os: PlatformOperatingSystem,
  addonPath: string | undefined,
): ClaudeWorkerTranscriptFs | undefined {
  if (addonPath === undefined) return undefined;
  try {
    return createClaudeWorkerTranscriptFs(loadTranscriptFs(os, addonPath));
  } catch {
    return undefined;
  }
}
