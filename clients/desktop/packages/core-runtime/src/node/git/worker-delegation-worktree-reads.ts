import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import type {
  DelegationWorkspaceChange,
  DelegationWorkspaceChanges,
  ManagedDelegationWorktreeSummary,
} from '@canopy/protocol/delegation';
import type {
  DelegationRevisionParams,
  DelegationScopeParams,
} from '@canopy/protocol/canopy-core';
import { delegationHostOperatingSystem } from '../chat/delegation/delegation-host-ports';
import { canopyCapabilityUnavailableError } from '../../runtime/errors';
import type {
  W5ConfinedFileReader,
  W5ConfinedFileReaderSource,
} from '../w5/commit-log/capture-contract';

const OBJECT_ID = /^[a-f0-9]{40,64}$/;
const CHANGE_LIST_FILES = 200;
const CHANGE_LISTING_BYTES = 16 * 1024 * 1024;
const CHANGE_DIFF_BYTES = 64 * 1024;
const CHANGE_LISTING_DIFF_BYTES = 512 * 1024;
const MAX_READ_FILE_BYTES = 1024 * 1024;
/**
 * The changes dialog diffs a file up to Electron main's per-file limit
 * (32 MiB), within per-listing budgets for starting copies and checkout reads
 * (16 MiB each, as Electron main's reader); past them a file is list-only.
 */
const CHANGE_FILE_BYTES = 32 * 1024 * 1024;
const CHANGE_BASE_BYTES = 16 * 1024 * 1024;
const CHANGE_CHECKOUT_BYTES = 16 * 1024 * 1024;
/** Flagged (assume-unchanged or skip-worktree) files verified per read. */
const FLAGGED_SCAN_MAX_FILES = 256;
const FLAGGED_SCAN_MAX_BYTES = 8 * 1024 * 1024;
const SUMMARY_ANALYZED_FILES = 200;
/** Baseline plus checkout bytes the summary lets Git count in one read. */
const SUMMARY_CONTENT_BYTES = 16 * 1024 * 1024;
const SUMMARY_TOP_FILES = 10;
const SUMMARY_SUBJECT_MAX_CHARS = 160;
const INDEX_LISTING_BYTES = 64 * 1024 * 1024;
/** Upper bound on `.git`, `gitdir`, and `commondir` pointer files. */
const MAX_GIT_POINTER_BYTES = 16 * 1024;

const PROTECTED_SEGMENTS = new Set([
  '.git',
  '.gitmodules',
  '.codex',
  '.claude',
  '.ssh',
  '.aws',
  '.kube',
  '.config',
  '.canopy',
  '.npmrc',
  '.netrc',
  'auth.json',
  'credentials',
]);

const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;

function isWindowsNameAlias(segment: string): boolean {
  return (
    /[. ]$/.test(segment) ||
    /~[0-9]/.test(segment) ||
    WINDOWS_DEVICE_NAME.test(segment)
  );
}

/**
 * Validates that a relative worktree path is clean, normalized, non-escaping,
 * and never enters Git internals or protected secret/config files.
 */
export function validIsolatedDelegationPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') >= 4096
  )
    return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/'))
    return false;
  const segments = value.split('/');
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      (delegationHostOperatingSystem() === 'win32' &&
        isWindowsNameAlias(segment)) ||
      Array.from(segment).some(
        (character) =>
          character.charCodeAt(0) < 32 ||
          character === '\\' ||
          character === ':',
      ) ||
      PROTECTED_SEGMENTS.has(lower) ||
      lower.startsWith('.env') ||
      lower.endsWith('.pem') ||
      lower.endsWith('.key')
    )
      return false;
  }
  return true;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

interface StatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

function sameStatIdentity(a: StatIdentity, b: StatIdentity): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Strips Windows' standard extended-length drive (`\\?\C:\...`) and UNC
 * (`\\?\UNC\server\share\...`) prefixes while refusing device namespaces
 * (`\\.\...`) and volume GUID paths (`\\?\Volume{...}\`) by returning null.
 */
function normalizeCanonicalPath(raw: string, isWin32: boolean): string | null {
  if (!isWin32) {
    if (raw.length > 1 && raw.endsWith(path.sep)) return raw.slice(0, -1);
    return raw;
  }
  let normalized = raw;
  if (normalized.startsWith('\\\\?\\UNC\\')) {
    normalized = `\\\\${normalized.slice(8)}`;
  } else if (/^\\\\\?\\[A-Za-z]:\\/.test(normalized)) {
    normalized = normalized.slice(4);
  }
  if (normalized.startsWith('\\\\?\\') || normalized.startsWith('\\\\.\\')) {
    return null;
  }
  if (
    normalized.length > 1 &&
    normalized.endsWith(path.sep) &&
    !/^[A-Za-z]:\\$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function canonicalPathsEqual(
  left: string,
  right: string,
  isWin32: boolean,
): boolean {
  const a = normalizeCanonicalPath(left, isWin32);
  const b = normalizeCanonicalPath(right, isWin32);
  if (a === null || b === null) return false;
  return isWin32 ? a.toUpperCase() === b.toUpperCase() : a === b;
}

/**
 * Returns true when `candidate` equals or lies inside `root`, or when either
 * canonical path cannot be normalized (fail closed for outside-worktree checks).
 */
function isCanonicalPathEqualOrInside(
  root: string,
  candidate: string,
  isWin32: boolean,
): boolean {
  const normalizedRoot = normalizeCanonicalPath(root, isWin32);
  const normalizedCandidate = normalizeCanonicalPath(candidate, isWin32);
  if (normalizedRoot === null || normalizedCandidate === null) return true;
  const comparableRoot = isWin32
    ? normalizedRoot.toUpperCase()
    : normalizedRoot;
  const comparableCandidate = isWin32
    ? normalizedCandidate.toUpperCase()
    : normalizedCandidate;
  const prefix = comparableRoot.endsWith(path.sep)
    ? comparableRoot
    : `${comparableRoot}${path.sep}`;
  return (
    comparableCandidate === comparableRoot ||
    comparableCandidate.startsWith(prefix)
  );
}

/**
 * Confirms `actualReal` resolves strictly beneath `realRoot` with the exact
 * expected relative path `segments` (no symlink, junction, mount-point,
 * volume-GUID, or shortname redirection).
 */
function isExpectedConfinedRealPath(
  realRoot: string,
  segments: readonly string[],
  actualReal: string,
  isWin32: boolean,
): boolean {
  const normalizedRoot = normalizeCanonicalPath(realRoot, isWin32);
  const normalizedActual = normalizeCanonicalPath(actualReal, isWin32);
  if (normalizedRoot === null || normalizedActual === null) return false;
  if (segments.length === 0) {
    return isWin32
      ? normalizedActual.toUpperCase() === normalizedRoot.toUpperCase()
      : normalizedActual === normalizedRoot;
  }
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  const startsInside = isWin32
    ? normalizedActual.toUpperCase().startsWith(rootPrefix.toUpperCase())
    : normalizedActual.startsWith(rootPrefix);
  if (!startsInside) return false;
  const tail = normalizedActual.slice(rootPrefix.length);
  if (tail.length === 0 || tail.includes('\0')) return false;
  if (
    isWin32 &&
    (tail.includes(':') || (path.sep === '\\' && tail.includes('/')))
  ) {
    return false;
  }
  const actualSegments = tail.split(path.sep);
  if (actualSegments.length !== segments.length) return false;
  for (let index = 0; index < segments.length; index += 1) {
    const expectedSeg = segments[index] ?? '';
    const actualSeg = actualSegments[index] ?? '';
    if (actualSeg.length === 0 || actualSeg === '.' || actualSeg === '..') {
      return false;
    }
    const matches = isWin32
      ? actualSeg.toUpperCase() === expectedSeg.toUpperCase()
      : actualSeg === expectedSeg;
    if (!matches) return false;
  }
  return true;
}

/**
 * The on-disk names of `actualReal` below `realRoot` (Windows spelling), or
 * null when it is not strictly beneath it. Only called after
 * `isExpectedConfinedRealPath` has matched the expected segments.
 */
function confinedRealPathSegments(
  realRoot: string,
  actualReal: string,
): readonly string[] | null {
  const normalizedRoot = normalizeCanonicalPath(realRoot, true);
  const normalizedActual = normalizeCanonicalPath(actualReal, true);
  if (normalizedRoot === null || normalizedActual === null) return null;
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  if (!normalizedActual.toUpperCase().startsWith(rootPrefix.toUpperCase())) {
    return null;
  }
  const tail = normalizedActual.slice(rootPrefix.length);
  if (tail.length === 0) return null;
  return tail.split(path.sep);
}

/**
 * Probes `candidatePath` with `readlink` to refuse symlinks, NTFS junctions,
 * and other reparse points. On a regular non-reparse file or directory,
 * `readlink` fails with `EINVAL` (`ERROR_NOT_A_REPARSE_POINT` on Windows);
 * any resolved link target or any other error code (such as `UNKNOWN` for
 * unsupported reparse tags, `EACCES`, or `ENOENT`) fails closed.
 */
async function assertNotReparsePointWindows(
  candidatePath: string,
): Promise<boolean> {
  try {
    await fs.readlink(candidatePath);
    return false;
  } catch (error) {
    return errorCode(error) === 'EINVAL';
  }
}

interface VerifiedWorktree {
  readonly cwd: string;
  readonly gitDir: string;
  readonly commonDir: string;
  /** Windows only: the handle-anchored reader every file read goes through. */
  readonly windowsReader: W5ConfinedFileReader | null;
}

/**
 * Reads a small regular (non-symlink, non-reparse-point) metadata file through
 * an open descriptor with an enforced byte bound and cancellation checks.
 */
async function readBoundedSmallFile(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const isWin32 = delegationHostOperatingSystem() === 'win32';
  let beforeWindows: BigIntStats | undefined;
  let realParentWindows: string | undefined;
  const leafName = path.basename(filePath);
  if (isWin32) {
    beforeWindows = await fs.lstat(filePath, { bigint: true });
    if (
      beforeWindows.isSymbolicLink() ||
      !beforeWindows.isFile() ||
      beforeWindows.nlink !== 1n ||
      beforeWindows.ino === 0n ||
      beforeWindows.size > BigInt(maxBytes) ||
      !(await assertNotReparsePointWindows(filePath))
    ) {
      throw new Error('Metadata pointer file is invalid or oversized.');
    }
    realParentWindows = await fs.realpath(path.dirname(filePath));
    const realFileBefore = await fs.realpath(filePath);
    if (
      !isExpectedConfinedRealPath(
        realParentWindows,
        [leafName],
        realFileBefore,
        true,
      )
    ) {
      throw new Error('Metadata pointer file is invalid or oversized.');
    }
  }
  const base =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await fs.open(filePath, base);
  try {
    signal.throwIfAborted();
    if (isWin32 && beforeWindows && realParentWindows !== undefined) {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.size > BigInt(maxBytes) ||
        !sameStatIdentity(beforeWindows, opened)
      ) {
        throw new Error('Metadata pointer file is invalid or oversized.');
      }
      const afterOpen = await fs.lstat(filePath, { bigint: true });
      if (
        afterOpen.isSymbolicLink() ||
        !afterOpen.isFile() ||
        afterOpen.nlink !== 1n ||
        !sameStatIdentity(opened, afterOpen) ||
        !(await assertNotReparsePointWindows(filePath)) ||
        !isExpectedConfinedRealPath(
          realParentWindows,
          [leafName],
          await fs.realpath(filePath),
          true,
        )
      ) {
        throw new Error('Metadata pointer file is invalid or oversized.');
      }
      const size = Number(opened.size);
      if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
        throw new Error('Metadata pointer file is invalid or oversized.');
      }
      const buffer = Buffer.allocUnsafe(Math.min(size + 1, maxBytes + 1));
      let offset = 0;
      while (offset < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) {
        throw new Error('Metadata pointer file exceeded the byte limit.');
      }
      const end = await handle.stat({ bigint: true });
      if (
        !end.isFile() ||
        end.nlink !== 1n ||
        !sameStatIdentity(opened, end) ||
        end.size !== opened.size ||
        end.mtimeNs !== opened.mtimeNs ||
        end.ctimeNs !== opened.ctimeNs
      ) {
        throw new Error('Metadata pointer file changed during read.');
      }
      return buffer.subarray(0, offset).toString('utf8');
    }
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      throw new Error('Metadata pointer file is invalid or oversized.');
    }
    const buffer = Buffer.allocUnsafe(Math.min(info.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      throw new Error('Metadata pointer file exceeded the byte limit.');
    }
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Verifies that the worktree's `.git` file is a plain (non-symlink) pointer
 * to a linked worktree gitdir outside the worktree itself (supporting both
 * absolute and relative `worktree.useRelativePaths=true` pointers), and
 * returns the canonical `gitDir` and `commonDir` so every subsequent Git
 * invocation pins them explicitly and never re-reads `<cwd>/.git`.
 */
async function verifyWorktreeGitPointer(
  cwd: string,
  signal: AbortSignal,
): Promise<{ readonly gitDir: string; readonly commonDir: string }> {
  const isWin32 = delegationHostOperatingSystem() === 'win32';
  const gitPointer = path.join(cwd, '.git');
  let raw: string;
  try {
    raw = await readBoundedSmallFile(gitPointer, MAX_GIT_POINTER_BYTES, signal);
  } catch {
    throw new Error(
      'Isolated worktree .git pointer is missing, oversized, or inaccessible.',
    );
  }
  const content = raw.trim();
  if (!content.startsWith('gitdir: ')) {
    throw new Error('Isolated worktree .git pointer format is unrecognized.');
  }
  const rawGitDir = content.slice('gitdir: '.length).trim();
  if (!rawGitDir || rawGitDir.includes('\0')) {
    throw new Error('Isolated worktree .git pointer target is empty.');
  }
  const gitDir = path.isAbsolute(rawGitDir)
    ? rawGitDir
    : path.resolve(cwd, rawGitDir);
  // Canonicalize gitDir before the containment check: an intermediate symlink
  // in the raw gitdir path (e.g. /tmp/evil → inside the worktree) would let a
  // plain string comparison pass while git is directed into the sandbox.
  let realGitDir: string;
  try {
    realGitDir = await fs.realpath(gitDir);
  } catch {
    throw new Error('Isolated worktree .git gitdir could not be verified.');
  }
  if (isCanonicalPathEqualOrInside(cwd, realGitDir, isWin32)) {
    throw new Error(
      'Isolated worktree .git pointer must not reference a path inside the worktree.',
    );
  }
  try {
    const gitDirStat = await fs.lstat(realGitDir);
    if (
      !gitDirStat.isDirectory() ||
      gitDirStat.isSymbolicLink() ||
      (isWin32 && !(await assertNotReparsePointWindows(realGitDir)))
    ) {
      throw new Error('Isolated worktree .git gitdir is not a directory.');
    }
    const rawCommonDir = (
      await readBoundedSmallFile(
        path.join(realGitDir, 'commondir'),
        MAX_GIT_POINTER_BYTES,
        signal,
      )
    ).trim();
    if (!rawCommonDir || rawCommonDir.includes('\0')) {
      throw new Error('Isolated worktree .git gitdir is missing commondir.');
    }
    const commonDirCandidate = path.isAbsolute(rawCommonDir)
      ? rawCommonDir
      : path.resolve(realGitDir, rawCommonDir);
    const realCommonDir = await fs.realpath(commonDirCandidate);
    if (isCanonicalPathEqualOrInside(cwd, realCommonDir, isWin32)) {
      throw new Error(
        'Isolated worktree .git commondir must not reference a path inside the worktree.',
      );
    }
    const commonDirStat = await fs.lstat(realCommonDir);
    if (
      !commonDirStat.isDirectory() ||
      commonDirStat.isSymbolicLink() ||
      (isWin32 && !(await assertNotReparsePointWindows(realCommonDir)))
    ) {
      throw new Error('Isolated worktree .git commondir is not a directory.');
    }
    const rawBackPointer = (
      await readBoundedSmallFile(
        path.join(realGitDir, 'gitdir'),
        MAX_GIT_POINTER_BYTES,
        signal,
      )
    ).trim();
    if (!rawBackPointer || rawBackPointer.includes('\0')) {
      throw new Error('Isolated worktree .git gitdir is missing gitdir.');
    }
    const backPointerCandidate = path.isAbsolute(rawBackPointer)
      ? rawBackPointer
      : path.resolve(realGitDir, rawBackPointer);
    const realBackPointer = await fs.realpath(backPointerCandidate);
    const realGitPointer = await fs.realpath(gitPointer);
    if (!canonicalPathsEqual(realBackPointer, realGitPointer, isWin32)) {
      throw new Error(
        'Isolated worktree .git gitdir does not point back to this worktree.',
      );
    }
    return { gitDir: realGitDir, commonDir: realCommonDir };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Isolated worktree'))
      throw error;
    throw new Error('Isolated worktree .git gitdir could not be verified.');
  }
}

/**
 * Verifies the delegation directory, its `worktrees` container, and the
 * target worktree are all real directories (no symlinks, junctions, or other
 * reparse points) and that the canonical worktree path stays strictly inside
 * `worktrees/<delegationId>`.
 */
async function canonicalDelegationRoot(
  delegationDirectory: string,
  delegationId: string,
  signal: AbortSignal,
  confinedReader: W5ConfinedFileReaderSource | undefined,
): Promise<VerifiedWorktree> {
  signal.throwIfAborted();
  const isWin32 = delegationHostOperatingSystem() === 'win32';
  const worktreesDir = path.join(delegationDirectory, 'worktrees');
  const isolated = path.join(worktreesDir, delegationId);
  for (const candidate of [delegationDirectory, worktreesDir, isolated]) {
    const info = await fs.lstat(candidate, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('Isolated workspace root is not a real directory.');
    if (isWin32 && candidate !== delegationDirectory) {
      if (!(await assertNotReparsePointWindows(candidate))) {
        throw new Error('Isolated workspace root is not a real directory.');
      }
      const followed = await fs.stat(candidate, { bigint: true });
      if (!followed.isDirectory() || !sameStatIdentity(info, followed)) {
        throw new Error('Isolated workspace root is not a real directory.');
      }
    }
  }
  const [realDelegation, realWorktrees, realIsolated] = await Promise.all([
    fs.realpath(delegationDirectory),
    fs.realpath(worktreesDir),
    fs.realpath(isolated),
  ]);
  if (
    !isExpectedConfinedRealPath(
      realDelegation,
      ['worktrees'],
      realWorktrees,
      isWin32,
    ) ||
    !isExpectedConfinedRealPath(
      realWorktrees,
      [delegationId],
      realIsolated,
      isWin32,
    )
  ) {
    throw new Error('Isolated workspace root escapes its container.');
  }
  const { gitDir, commonDir } = await verifyWorktreeGitPointer(
    realIsolated,
    signal,
  );
  return {
    cwd: realIsolated,
    gitDir,
    commonDir,
    windowsReader: isWin32 ? (confinedReader?.() ?? null) : null,
  };
}

const O_NOFOLLOW_ANY_DARWIN = 0x20000000;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Opens `segments` beneath `root` without ever following a symlink on POSIX,
 * so the resolution cannot be redirected outside the worktree while it is
 * mutated. macOS refuses a symlink in any path component with `O_NOFOLLOW_ANY`.
 * Linux walks one component at a time from a held directory descriptor, opening
 * each name through `/proc/self/fd/<dirfd>` with `O_NOFOLLOW`. Windows uses
 * {@link readConfinedFileWindows} instead.
 */
async function openConfinedNoFollow(
  root: string,
  segments: readonly string[],
): Promise<fs.FileHandle> {
  const base =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const os = delegationHostOperatingSystem();
  if (os === 'darwin') {
    return fs.open(path.join(root, ...segments), base | O_NOFOLLOW_ANY_DARWIN);
  }
  if (os === 'linux') {
    const directoryFlags = base | fsConstants.O_DIRECTORY | noFollow;
    let directory = await fs.open(root, directoryFlags);
    try {
      for (const segment of segments.slice(0, -1)) {
        const next = await fs.open(
          `/proc/self/fd/${directory.fd}/${segment}`,
          directoryFlags,
        );
        await directory.close();
        directory = next;
      }
      return await fs.open(
        `/proc/self/fd/${directory.fd}/${segments[segments.length - 1] ?? ''}`,
        base | noFollow,
      );
    } finally {
      await directory.close();
    }
  }
  throw new Error('Confined no-follow file reads require macOS or Linux.');
}

/**
 * Walks and verifies `root` plus every intermediate directory component on
 * Windows, refusing symlinks, junctions, mount points, and other reparse
 * points via `lstat`, `readlink`, `stat` identity equality, and `realpath`
 * containment against `realRoot`. It classifies entries only; the read itself
 * is handle-anchored (see `readConfinedFileWindows`).
 */
async function verifyWindowsAnchorChain(
  root: string,
  realRoot: string,
  rootIdentity: StatIdentity,
  segments: readonly string[],
): Promise<
  | { readonly kind: 'absent' }
  | { readonly kind: 'unsafe' }
  | { readonly kind: 'ok'; readonly parentPath: string }
> {
  try {
    const rootLstat = await fs.lstat(root, { bigint: true });
    if (
      !rootLstat.isDirectory() ||
      rootLstat.isSymbolicLink() ||
      !sameStatIdentity(rootLstat, rootIdentity) ||
      !(await assertNotReparsePointWindows(root))
    ) {
      return { kind: 'unsafe' };
    }
    const rootStat = await fs.stat(root, { bigint: true });
    if (!rootStat.isDirectory() || !sameStatIdentity(rootLstat, rootStat)) {
      return { kind: 'unsafe' };
    }
    if (!canonicalPathsEqual(realRoot, await fs.realpath(root), true)) {
      return { kind: 'unsafe' };
    }
  } catch {
    return { kind: 'unsafe' };
  }

  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index] ?? '');
    let linfo: BigIntStats;
    try {
      linfo = await fs.lstat(current, { bigint: true });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
      return { kind: 'unsafe' };
    }
    if (linfo.isSymbolicLink()) return { kind: 'unsafe' };
    if (!linfo.isDirectory()) {
      if (linfo.isFile()) return { kind: 'absent' };
      return { kind: 'unsafe' };
    }
    if (linfo.ino === 0n) return { kind: 'unsafe' };
    if (!(await assertNotReparsePointWindows(current))) {
      return { kind: 'unsafe' };
    }
    try {
      const sinfo = await fs.stat(current, { bigint: true });
      if (!sinfo.isDirectory() || !sameStatIdentity(linfo, sinfo)) {
        return { kind: 'unsafe' };
      }
      const realCurrent = await fs.realpath(current);
      if (
        !isExpectedConfinedRealPath(
          realRoot,
          segments.slice(0, index + 1),
          realCurrent,
          true,
        )
      ) {
        return { kind: 'unsafe' };
      }
    } catch {
      return { kind: 'unsafe' };
    }
  }
  return { kind: 'ok', parentPath: current };
}

/**
 * Windows confined worktree file read. Pathname checks (`lstat`, `readlink`,
 * `stat` identity and `realpath` containment across `root` and every
 * component) classify the entry and refuse symlinks, junctions, mount points,
 * hard links and other reparse points. Pathname checks alone cannot bind an
 * opened file to the verified chain while a component is swapped, so the
 * bytes are read only through `reader`, the owned-child addon's
 * handle-anchored walk (`confined_read_win.c`). Fails closed on anything it
 * cannot prove.
 */
async function readConfinedFileWindows(
  root: string,
  segments: readonly string[],
  maxBytes: number,
  reader: W5ConfinedFileReader,
): Promise<
  | { readonly kind: 'absent' }
  | { readonly kind: 'unsafe' }
  | { readonly kind: 'file'; readonly bytes: Buffer }
> {
  let rootIdentity: StatIdentity;
  let realRoot: string;
  try {
    const rootLstat = await fs.lstat(root, { bigint: true });
    if (
      !rootLstat.isDirectory() ||
      rootLstat.isSymbolicLink() ||
      rootLstat.ino === 0n ||
      !(await assertNotReparsePointWindows(root))
    ) {
      return { kind: 'unsafe' };
    }
    const rootStat = await fs.stat(root, { bigint: true });
    if (!rootStat.isDirectory() || !sameStatIdentity(rootLstat, rootStat)) {
      return { kind: 'unsafe' };
    }
    realRoot = await fs.realpath(root);
    if (!canonicalPathsEqual(root, realRoot, true)) {
      return { kind: 'unsafe' };
    }
    rootIdentity = { dev: rootLstat.dev, ino: rootLstat.ino };
  } catch {
    return { kind: 'unsafe' };
  }

  const preAnchor = await verifyWindowsAnchorChain(
    root,
    realRoot,
    rootIdentity,
    segments,
  );
  if (preAnchor.kind !== 'ok') return preAnchor;

  const target = path.join(
    preAnchor.parentPath,
    segments[segments.length - 1] ?? '',
  );
  let leafBefore: BigIntStats;
  try {
    leafBefore = await fs.lstat(target, { bigint: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
    return { kind: 'unsafe' };
  }
  if (
    leafBefore.isSymbolicLink() ||
    !leafBefore.isFile() ||
    leafBefore.nlink !== 1n ||
    leafBefore.ino === 0n ||
    leafBefore.size > BigInt(maxBytes) ||
    !(await assertNotReparsePointWindows(target))
  ) {
    return { kind: 'unsafe' };
  }
  // NTFS names are case-insensitive, so Git's index spelling (`segments`)
  // can differ in case from the names on disk; the native walk compares the
  // handle's final path exactly, so it gets the on-disk spelling that
  // `realpath` reports and the containment check below has verified. Callers
  // keep Git's path for what they return.
  let diskSegments: readonly string[];
  try {
    const realTargetBefore = await fs.realpath(target);
    if (
      !isExpectedConfinedRealPath(realRoot, segments, realTargetBefore, true)
    ) {
      return { kind: 'unsafe' };
    }
    const onDisk = confinedRealPathSegments(realRoot, realTargetBefore);
    if (onDisk === null || onDisk.length !== segments.length) {
      return { kind: 'unsafe' };
    }
    diskSegments = onDisk;
  } catch {
    return { kind: 'unsafe' };
  }

  // The bytes come only from the handle-anchored native walk: each component
  // opens relative to its parent's handle without following any reparse
  // point, and the file handle must have exactly one link on the root's
  // volume, keep its identity across the read and still name the intended
  // in-root path (a hard link, or a swap to one, is `unsafe-path`). The
  // pathname checks above only classify the entry.
  const read = await reader.read(realRoot, diskSegments, maxBytes);
  if (read.state === 'absent') return { kind: 'absent' };
  if (read.state !== 'present') return { kind: 'unsafe' };
  if (read.bytes.byteLength > maxBytes) return { kind: 'unsafe' };
  return { kind: 'file', bytes: Buffer.from(read.bytes) };
}

/**
 * Opens a confined regular file under `root` without following any symlink,
 * junction, or other reparse point in its path (see `openConfinedNoFollow` on
 * POSIX and `readConfinedFileWindows` on Windows), verifies on the opened file
 * descriptor that it is a non-hard-linked regular file within `maxBytes`, and
 * returns its bounded content without letting Git reopen the path.
 */
async function readConfinedFileSafely(
  worktree: VerifiedWorktree,
  relativePath: string,
  maxBytes: number,
): Promise<
  | { readonly kind: 'absent' }
  | { readonly kind: 'unsafe' }
  | { readonly kind: 'file'; readonly bytes: Buffer }
> {
  if (!validIsolatedDelegationPath(relativePath)) return { kind: 'unsafe' };
  const root = worktree.cwd;
  const segments = relativePath.split('/');
  if (delegationHostOperatingSystem() === 'win32') {
    // Without the handle-anchored reader no Windows read is confined.
    if (!worktree.windowsReader) return { kind: 'unsafe' };
    return readConfinedFileWindows(
      root,
      segments,
      maxBytes,
      worktree.windowsReader,
    );
  }
  // Classification only: a missing or non-directory component reads as absent
  // and a symlink as unsafe. Confinement comes from the no-follow open below.
  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]);
    let info: Stats;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
      return { kind: 'unsafe' };
    }
    if (info.isSymbolicLink()) return { kind: 'unsafe' };
    if (!info.isDirectory()) return { kind: 'absent' };
  }
  let handle: fs.FileHandle;
  try {
    handle = await openConfinedNoFollow(root, segments);
  } catch (error) {
    // A component swapped for a symlink since the check above fails the open
    // (ELOOP or ENOTDIR); only a plain miss is absent.
    if (errorCode(error) === 'ENOENT') return { kind: 'absent' };
    return { kind: 'unsafe' };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      return { kind: 'unsafe' };
    }
    const buffer = Buffer.allocUnsafe(Math.min(info.size + 1, maxBytes + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return { kind: 'unsafe' };
    return { kind: 'file', bytes: buffer.subarray(0, offset) };
  } finally {
    await handle.close();
  }
}

function blobId(like: string, content: Buffer): string {
  return createHash(like.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest('hex');
}

function countTextLines(bytes: Buffer): number {
  if (bytes.length === 0 || bytes.includes(0)) return 0;
  const text = bytes.toString('utf8');
  const lines = text.split('\n');
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

function buildAddedUnifiedDiff(relativePath: string, bytes: Buffer): string {
  if (bytes.length === 0 || bytes.includes(0)) return '';
  const text = bytes.toString('utf8');
  const hasTrailingNewline = text.endsWith('\n');
  const lines = hasTrailingNewline
    ? text.slice(0, -1).split('\n')
    : text.split('\n');
  const header = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ];
  const body = lines.map((line) => `+${line}`);
  if (!hasTrailingNewline) body.push('\\ No newline at end of file');
  return `${[...header, ...body].join('\n')}\n`;
}

function buildDeletedUnifiedDiff(relativePath: string, bytes: Buffer): string {
  if (bytes.length === 0 || bytes.includes(0)) return '';
  const text = bytes.toString('utf8');
  const hasTrailingNewline = text.endsWith('\n');
  const lines = hasTrailingNewline
    ? text.slice(0, -1).split('\n')
    : text.split('\n');
  const header = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'deleted file mode 100644',
    `--- a/${relativePath}`,
    '+++ /dev/null',
    `@@ -1,${lines.length} +0,0 @@`,
  ];
  const body = lines.map((line) => `-${line}`);
  if (!hasTrailingNewline) body.push('\\ No newline at end of file');
  return `${[...header, ...body].join('\n')}\n`;
}

const DIFF_CONTEXT_LINES = 3;
/** Largest edit script the line diff searches for before falling back. */
const DIFF_MAX_EDITS = 500;
/** Largest combined changed middle (lines) Myers diffs synchronously on the daemon. */
const DIFF_MAX_MIDDLE_LINES = 8_000;
const NO_NEWLINE_MARK = '\u0001';

type DiffOp = '=' | '-' | '+';

/**
 * Myers' O(ND) line diff. Returns one op per aligned line, or undefined when
 * the edit script is longer than `maxEdits` (the caller then falls back to one
 * replaced block).
 */
function myersDiff(
  a: readonly string[],
  b: readonly string[],
  maxEdits: number,
): DiffOp[] | undefined {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  const limit = Math.min(n + m, maxEdits);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d ||
        (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const ops: DiffOp[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step -= 1) {
          const prior = trace[step] ?? v;
          const diagonal = cx - cy;
          const previousDiagonal =
            diagonal === -step ||
            (diagonal !== step &&
              (prior[offset + diagonal - 1] ?? 0) <
                (prior[offset + diagonal + 1] ?? 0))
              ? diagonal + 1
              : diagonal - 1;
          const px = prior[offset + previousDiagonal] ?? 0;
          const py = px - previousDiagonal;
          while (cx > px && cy > py) {
            ops.push('=');
            cx -= 1;
            cy -= 1;
          }
          ops.push(cx === px ? '+' : '-');
          cx = px;
          cy = py;
        }
        while (cx > 0 && cy > 0) {
          ops.push('=');
          cx -= 1;
          cy -= 1;
        }
        return ops.reverse();
      }
    }
  }
  return undefined;
}

function splitDiffLines(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  const text = buf.toString('utf8');
  if (text.endsWith('\n')) return text.slice(0, -1).split('\n');
  const lines = text.split('\n');
  lines[lines.length - 1] += NO_NEWLINE_MARK;
  return lines;
}

function diffMiddleOps(
  middleBefore: readonly string[],
  middleAfter: readonly string[],
): DiffOp[] {
  if (middleBefore.length + middleAfter.length <= DIFF_MAX_MIDDLE_LINES) {
    const ops = myersDiff(middleBefore, middleAfter, DIFF_MAX_EDITS);
    if (ops) return ops;
  }
  return [
    ...middleBefore.map((): DiffOp => '-'),
    ...middleAfter.map((): DiffOp => '+'),
  ];
}

function countDiffLines(
  beforeBytes: Buffer,
  afterBytes: Buffer,
): { readonly additions: number; readonly deletions: number } {
  if (beforeBytes.includes(0) || afterBytes.includes(0)) {
    return { additions: 0, deletions: 0 };
  }
  if (beforeBytes.length === 0) {
    return { additions: countTextLines(afterBytes), deletions: 0 };
  }
  if (afterBytes.length === 0) {
    return { additions: 0, deletions: countTextLines(beforeBytes) };
  }
  const before = splitDiffLines(beforeBytes);
  const after = splitDiffLines(afterBytes);
  let prefix = 0;
  const shortest = Math.min(before.length, after.length);
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  if (prefix === before.length && prefix === after.length) {
    return { additions: 0, deletions: 0 };
  }
  const middleBefore = before.slice(prefix, before.length - suffix);
  const middleAfter = after.slice(prefix, after.length - suffix);
  const middle = diffMiddleOps(middleBefore, middleAfter);
  let additions = 0;
  let deletions = 0;
  for (const op of middle) {
    if (op === '+') additions += 1;
    else if (op === '-') deletions += 1;
  }
  return { additions, deletions };
}

/**
 * Builds contextual unified-diff hunks for a modified file from the safely
 * read buffers. Common leading and trailing lines are trimmed and the middle
 * is diffed with Myers' algorithm, so distant edits become separate hunks and
 * a bounded response starts at the first edit. A final line without a newline
 * carries a marker so it compares as different from the same text with one.
 */
function buildReplacedUnifiedDiff(
  relativePath: string,
  beforeBytes: Buffer,
  afterBytes: Buffer,
): string {
  if (beforeBytes.includes(0) || afterBytes.includes(0)) return '';
  const before = splitDiffLines(beforeBytes);
  const after = splitDiffLines(afterBytes);
  let prefix = 0;
  const shortest = Math.min(before.length, after.length);
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  if (prefix === before.length && prefix === after.length) return '';
  const middleBefore = before.slice(prefix, before.length - suffix);
  const middleAfter = after.slice(prefix, after.length - suffix);
  const middle = diffMiddleOps(middleBefore, middleAfter);
  const ops: DiffOp[] = [
    ...Array.from({ length: prefix }, (): DiffOp => '='),
    ...middle,
    ...Array.from({ length: suffix }, (): DiffOp => '='),
  ];
  // oldAt[i] and newAt[i] count the lines of each side before op i.
  const oldAt = new Int32Array(ops.length + 1);
  const newAt = new Int32Array(ops.length + 1);
  const changes: number[] = [];
  ops.forEach((op, index) => {
    oldAt[index + 1] = (oldAt[index] ?? 0) + (op === '+' ? 0 : 1);
    newAt[index + 1] = (newAt[index] ?? 0) + (op === '-' ? 0 : 1);
    if (op !== '=') changes.push(index);
  });
  const out: string[] = [
    `diff --git a/${relativePath} b/${relativePath}`,
    `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
  ];
  const emit = (sign: ' ' | '-' | '+', line: string): void => {
    if (line.endsWith(NO_NEWLINE_MARK)) {
      out.push(`${sign}${line.slice(0, -1)}`);
      out.push('\\ No newline at end of file');
    } else {
      out.push(`${sign}${line}`);
    }
  };
  let cursor = 0;
  while (cursor < changes.length) {
    let last = cursor;
    while (
      last + 1 < changes.length &&
      (changes[last + 1] ?? 0) - (changes[last] ?? 0) - 1 <=
        2 * DIFF_CONTEXT_LINES
    ) {
      last += 1;
    }
    const from = Math.max(0, (changes[cursor] ?? 0) - DIFF_CONTEXT_LINES);
    const to = Math.min(
      ops.length,
      (changes[last] ?? 0) + 1 + DIFF_CONTEXT_LINES,
    );
    const oldCount = (oldAt[to] ?? 0) - (oldAt[from] ?? 0);
    const newCount = (newAt[to] ?? 0) - (newAt[from] ?? 0);
    const oldStart = (oldAt[from] ?? 0) + (oldCount > 0 ? 1 : 0);
    const newStart = (newAt[from] ?? 0) + (newCount > 0 ? 1 : 0);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let index = from; index < to; index += 1) {
      const op = ops[index];
      if (op === '+') emit('+', after[newAt[index] ?? 0] ?? '');
      else if (op === '-') emit('-', before[oldAt[index] ?? 0] ?? '');
      else emit(' ', before[oldAt[index] ?? 0] ?? '');
    }
    cursor = last + 1;
  }
  return `${out.join('\n')}\n`;
}

/**
 * Returns true when `relativePath` is a non-escaping relative path whose
 * target is absent under `root` without crossing any symlink, junction, or
 * other reparse point. Used to skip absent `skip-worktree` entries (e.g.
 * out-of-cone sparse-checkout paths) before charging the flagged-file scan
 * budget.
 */
async function isConfinedPathAbsent(
  root: string,
  relativePath: string,
): Promise<boolean> {
  if (
    relativePath.length === 0 ||
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/')
  ) {
    return false;
  }
  const isWin32 = delegationHostOperatingSystem() === 'win32';
  const segments = relativePath.split('/');
  let realRoot: string | undefined;
  if (isWin32) {
    try {
      realRoot = await fs.realpath(root);
      if (!canonicalPathsEqual(root, realRoot, true)) return false;
    } catch {
      return false;
    }
  }
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      (isWin32 &&
        (isWindowsNameAlias(segment) ||
          Array.from(segment).some(
            (character) =>
              character.charCodeAt(0) < 32 ||
              character === '\\' ||
              character === ':',
          )))
    ) {
      return false;
    }
    current = path.join(current, segment);
    try {
      const info = await fs.lstat(current, { bigint: true });
      if (info.isSymbolicLink()) return false;
      if (isWin32 && !(await assertNotReparsePointWindows(current))) {
        return false;
      }
      if (index < segments.length - 1) {
        if (!info.isDirectory()) return info.isFile();
        if (isWin32 && realRoot !== undefined) {
          const followed = await fs.stat(current, { bigint: true });
          if (!followed.isDirectory() || !sameStatIdentity(info, followed)) {
            return false;
          }
          if (
            !isExpectedConfinedRealPath(
              realRoot,
              segments.slice(0, index + 1),
              await fs.realpath(current),
              true,
            )
          ) {
            return false;
          }
        }
      }
    } catch (error) {
      const code = errorCode(error);
      return code === 'ENOENT' || code === 'ENOTDIR';
    }
  }
  return false;
}

const ZERO_OBJECT_ID = /^0+$/;

function contentHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function lineSimilarityScore(beforeBytes: Buffer, afterBytes: Buffer): number {
  if (
    beforeBytes.length === 0 ||
    afterBytes.length === 0 ||
    beforeBytes.includes(0) ||
    afterBytes.includes(0)
  ) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (const line of splitDiffLines(beforeBytes)) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  let sharedBytes = 0;
  for (const line of splitDiffLines(afterBytes)) {
    const remaining = counts.get(line);
    if (remaining && remaining > 0) {
      counts.set(line, remaining - 1);
      sharedBytes += Buffer.byteLength(line, 'utf8') + 1;
    }
  }
  return (2 * sharedBytes) / (beforeBytes.length + afterBytes.length);
}

/**
 * Git's diff trusts index entries marked `assume-unchanged` or `skip-worktree`
 * and skips reading them from disk. Compare each such entry safely against its
 * index blob hash using `readConfinedFileSafely` so edits are never hidden.
 */
async function flaggedIndexChanges(
  worktree: VerifiedWorktree,
  disabled: readonly string[],
  sparseCheckout: boolean,
  signal: AbortSignal,
  gitExecutable: string,
): Promise<
  Array<{ readonly path: string; readonly status: 'modified' | 'deleted' }>
> {
  const { cwd } = worktree;
  const entries = nulFields(
    await gitOutput(
      worktree,
      ['--no-optional-locks', 'ls-files', '-v', '-s', '-z'],
      signal,
      INDEX_LISTING_BYTES,
      [0],
      gitExecutable,
    ),
  );
  const changed: Array<{
    readonly path: string;
    readonly status: 'modified' | 'deleted';
  }> = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  for (let index = 0; index < entries.length; index += 1) {
    if (index > 0 && (index & 2047) === 0) {
      signal.throwIfAborted();
      await yieldEventLoop();
    }
    const entry = entries[index] ?? '';
    const first = entry[0] ?? '';
    const isSkipWorktreeTag = first === 'S' || first === 's';
    if (!isSkipWorktreeTag && (first < 'a' || first > 'z')) continue;
    signal.throwIfAborted();
    const match = /^([A-Za-z?]) ([0-7]{6}) ([a-f0-9]{40,64}) 0\t([^]+)$/.exec(
      entry,
    );
    if (!match) continue;
    const [, tag = '', mode, id = '', file = ''] = match;
    const skipWorktree = tag === 'S' || tag === 's';
    if (!skipWorktree && tag === tag.toUpperCase()) continue;
    if (mode === '160000') continue;
    // In a sparse checkout (`core.sparseCheckout=true`), out-of-cone entries
    // are marked skip-worktree and absent on disk; skip them before charging
    // the flagged-scan budget so sparse repos never emit false changes. Outside
    // sparse checkouts, deleting a skip-worktree file is reported as deleted.
    if (
      skipWorktree &&
      sparseCheckout &&
      (await isConfinedPathAbsent(cwd, file))
    ) {
      continue;
    }
    if (mode === '120000') {
      if (!validIsolatedDelegationPath(file)) {
        changed.push({ path: file, status: 'modified' });
        continue;
      }
      const segments = file.split('/');
      const isWin32 = delegationHostOperatingSystem() === 'win32';
      let parentsSafe = true;
      let current = cwd;
      let realCwd: string | undefined;
      if (isWin32) {
        try {
          realCwd = await fs.realpath(cwd);
          if (!canonicalPathsEqual(cwd, realCwd, true)) parentsSafe = false;
        } catch {
          parentsSafe = false;
        }
      }
      for (
        let segIdx = 0;
        parentsSafe && segIdx < segments.length - 1;
        segIdx += 1
      ) {
        current = path.join(current, segments[segIdx] ?? '');
        try {
          const parentInfo = await fs.lstat(current, { bigint: true });
          if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
            parentsSafe = false;
            break;
          }
          if (isWin32 && realCwd !== undefined) {
            if (!(await assertNotReparsePointWindows(current))) {
              parentsSafe = false;
              break;
            }
            const followed = await fs.stat(current, { bigint: true });
            if (
              !followed.isDirectory() ||
              !sameStatIdentity(parentInfo, followed) ||
              !isExpectedConfinedRealPath(
                realCwd,
                segments.slice(0, segIdx + 1),
                await fs.realpath(current),
                true,
              )
            ) {
              parentsSafe = false;
              break;
            }
          }
        } catch (error) {
          if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
            if (!skipWorktree || !sparseCheckout) {
              changed.push({ path: file, status: 'deleted' });
            }
            parentsSafe = false;
            current = '';
            break;
          }
          parentsSafe = false;
          break;
        }
      }
      if (!parentsSafe) {
        if (current !== '') changed.push({ path: file, status: 'modified' });
        continue;
      }
      const target = path.join(cwd, ...segments);
      try {
        const stat = await fs.lstat(target);
        const content = stat.isSymbolicLink()
          ? await fs.readlink(target, 'buffer')
          : undefined;
        if (!content || blobId(id, content) !== id) {
          changed.push({ path: file, status: 'modified' });
        }
      } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
          if (!skipWorktree || !sparseCheckout) {
            changed.push({ path: file, status: 'deleted' });
          }
        } else {
          changed.push({ path: file, status: 'modified' });
        }
      }
      continue;
    }
    // A delegate controls how many files it flags, so bound the scan: past the
    // budget a flagged file is reported as modified without being read.
    if (
      scannedFiles >= FLAGGED_SCAN_MAX_FILES ||
      scannedBytes >= FLAGGED_SCAN_MAX_BYTES
    ) {
      changed.push({ path: file, status: 'modified' });
      continue;
    }
    scannedFiles += 1;
    const read = await readConfinedFileSafely(
      worktree,
      file,
      MAX_READ_FILE_BYTES,
    );
    signal.throwIfAborted();
    if (read.kind === 'file') scannedBytes += read.bytes.length;
    if (read.kind === 'absent') {
      if (!skipWorktree || !sparseCheckout) {
        changed.push({ path: file, status: 'deleted' });
      }
      continue;
    }
    if (read.kind === 'unsafe') {
      // Protected, hard-linked, symlinked, or oversized flagged file: report
      // list-only modification without disclosing its content.
      changed.push({ path: file, status: 'modified' });
      continue;
    }
    if (blobId(id, read.bytes) !== id) {
      // The checkout may hold built-in conversions (for example eol=crlf) of
      // the index blob; only a difference from the converted baseline counts.
      if (!(await matchesConvertedIndexBlob(id, file, read.bytes))) {
        changed.push({ path: file, status: 'modified' });
      }
    }
  }
  return changed;

  async function matchesConvertedIndexBlob(
    objectId: string,
    file: string,
    checkout: Buffer,
  ): Promise<boolean> {
    try {
      const remainingFlaggedBytes = Math.max(
        0,
        FLAGGED_SCAN_MAX_BYTES - scannedBytes,
      );
      const baseline = await convertedBlob(
        worktree,
        objectId,
        disabled,
        signal,
        gitExecutable,
        Math.min(MAX_READ_FILE_BYTES, remainingFlaggedBytes),
        file,
      );
      scannedBytes += baseline.length;
      return baseline.equals(checkout);
    } catch {
      return false;
    }
  }
}

function gitNullDevice(): string {
  return delegationHostOperatingSystem() === 'win32' ? 'NUL' : '/dev/null';
}

function sanitizedGitEnv(worktree: VerifiedWorktree): NodeJS.ProcessEnv {
  const isWin32 = delegationHostOperatingSystem() === 'win32';
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitNullDevice(),
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    // Pin verified canonical gitdir, work-tree, and commondir so Git never
    // re-reads `<cwd>/.git` after verification (eliminating .git swap TOCTOU).
    GIT_DIR: worktree.gitDir,
    GIT_WORK_TREE: worktree.cwd,
    GIT_COMMON_DIR: worktree.commonDir,
  };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
  if (process.env.SystemRoot !== undefined)
    env.SystemRoot = process.env.SystemRoot;
  if (!isWin32 && process.env.SYSTEMROOT !== undefined)
    env.SYSTEMROOT = process.env.SYSTEMROOT;
  if (isWin32) {
    if (process.env.WINDIR !== undefined) env.WINDIR = process.env.WINDIR;
    if (process.env.TEMP !== undefined) env.TEMP = process.env.TEMP;
    if (process.env.TMP !== undefined) env.TMP = process.env.TMP;
    if (process.env.ComSpec !== undefined) env.ComSpec = process.env.ComSpec;
  }
  return env;
}

/**
 * The full argv for one isolated delegation Git read: pinned config overrides
 * (system and global config are disabled by `sanitizedGitEnv`) ahead of
 * `args`. On Windows it also sets `core.longpaths=true`, as the retained
 * desktop reader does (isolated-worktree.ts): delegated checkouts sit deep
 * under app data, and without it Git for Windows fails or misses changes on
 * paths past MAX_PATH.
 */
export function isolatedDelegationGitArgs(args: readonly string[]): string[] {
  const nullDevice = gitNullDevice();
  return [
    '-c',
    `core.hooksPath=${nullDevice}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    `core.attributesFile=${nullDevice}`,
    '-c',
    `core.excludesFile=${nullDevice}`,
    '-c',
    'protocol.allow=never',
    '-c',
    'diff.external=',
    '-c',
    'core.pager=cat',
    '-c',
    'log.showSignature=false',
    ...(delegationHostOperatingSystem() === 'win32'
      ? ['-c', 'core.longpaths=true']
      : []),
    ...args,
  ];
}

function gitOutput(
  worktree: VerifiedWorktree,
  args: readonly string[],
  signal: AbortSignal,
  maxBytes: number,
  okExitCodes: readonly number[] = [0],
  gitExecutable = 'git',
  input?: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Git read aborted.'));
      return;
    }
    const child = spawn(gitExecutable, isolatedDelegationGitArgs(args), {
      cwd: worktree.cwd,
      // Ignore stderr so Git warnings (e.g. CRLF/safecrlf) can never fill
      // the pipe buffer and deadlock the child.
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: sanitizedGitEnv(worktree),
    });
    // Git reads no input unless the caller supplies it; close stdin either way.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => {
      child.kill();
      finish(() => reject(new Error('Git read aborted.')));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        child.kill();
        finish(() => reject(new Error('Git output exceeded limit.')));
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', (error) => {
      finish(() => reject(error));
    });
    child.on('close', (code) => {
      finish(() => {
        if (code !== null && okExitCodes.includes(code)) {
          resolve(Buffer.concat(chunks));
          return;
        }
        reject(new Error(`Git exited with code ${String(code)}.`));
      });
    });
  });
}

/**
 * Splits NUL-delimited Git output. Decoding is fatal, as in Electron main's
 * reader: a path that is not UTF-8 fails the read instead of turning into a
 * replacement-character path that names a different file.
 */
function nulFields(buffer: Buffer): string[] {
  if (buffer.length === 0) return [];
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  const fields = text.split('\0');
  if (fields.length > 0 && fields[fields.length - 1] === '') fields.pop();
  return fields;
}

interface RawTrackedChange {
  readonly path: string;
  readonly submodule?: DelegationWorkspaceChange['change'];
  readonly status: 'added' | 'modified' | 'deleted';
  readonly beforeId?: string;
  readonly afterId?: string;
}

interface RepositoryReadConfig {
  readonly disabledFilters: readonly string[];
  readonly sparseCheckout: boolean;
}

async function readRepositoryReadConfig(
  worktree: VerifiedWorktree,
  signal: AbortSignal,
  gitExecutable: string,
): Promise<RepositoryReadConfig> {
  const raw = await gitOutput(
    worktree,
    ['config', '--list', '-z'],
    signal,
    CHANGE_LISTING_BYTES,
    [0],
    gitExecutable,
  );
  const filterNames = new Set<string>();
  let sparseCheckout = false;
  // Config values may hold any bytes, so they decode leniently; a key that is
  // not UTF-8 could name a filter this read cannot disable, so it refuses.
  for (const entry of raw.toString('utf8').split('\0')) {
    if (entry === '') continue;
    const newline = entry.indexOf('\n');
    const key = newline < 0 ? entry : entry.slice(0, newline);
    if (key.includes('\uFFFD')) {
      throw new Error(
        'Unsupported repository configuration for isolated checkout.',
      );
    }
    const value = newline < 0 ? '' : entry.slice(newline + 1).trim();
    if (/^filter\..+\.(?:process|clean|smudge|required)$/.test(key)) {
      filterNames.add(key.slice(0, key.lastIndexOf('.')));
    } else if (key === 'core.sparsecheckout') {
      sparseCheckout = value.toLowerCase() === 'true' || value === '1';
    }
  }
  const filters = Array.from(filterNames);
  if (filters.some((name) => name.includes('='))) {
    throw new Error(
      'Unsupported repository filter configuration for isolated checkout.',
    );
  }
  return {
    disabledFilters: filters.flatMap((name) => [
      '-c',
      `${name}.process=`,
      '-c',
      `${name}.clean=`,
      '-c',
      `${name}.smudge=`,
      '-c',
      `${name}.required=false`,
    ]),
    sparseCheckout,
  };
}

/**
 * Reads a blob with Git's built-in checkout conversions (custom filter drivers
 * are disabled). Git loads the whole blob before it writes, so the output cap
 * alone cannot bound memory: refuse blobs over the read limit by size first.
 * When `filterPath` is given, `spec` is an immutable object ID and `--path`
 * selects its `.gitattributes` rules so concurrent index restaging cannot swap
 * the blob between the size check and the read.
 */
async function convertedBlob(
  worktree: VerifiedWorktree,
  spec: string,
  disabled: readonly string[],
  signal: AbortSignal,
  gitExecutable: string,
  maxBytes: number = MAX_READ_FILE_BYTES,
  filterPath?: string,
): Promise<Buffer> {
  const limit = Math.min(maxBytes, CHANGE_FILE_BYTES);
  if (limit <= 0) {
    throw new Error('Baseline blob exceeds the read limit.');
  }
  const sizeOutput = await gitOutput(
    worktree,
    [
      '--no-optional-locks',
      ...disabled,
      'cat-file',
      '-s',
      '--end-of-options',
      spec,
    ],
    signal,
    64,
    [0],
    gitExecutable,
  );
  const size = Number(sizeOutput.toString('ascii').trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > limit) {
    throw new Error('Baseline blob exceeds the read limit.');
  }
  return gitOutput(
    worktree,
    [
      '--no-optional-locks',
      ...disabled,
      'cat-file',
      '--filters',
      ...(filterPath !== undefined ? [`--path=${filterPath}`] : []),
      '--end-of-options',
      spec,
    ],
    signal,
    limit,
    [0],
    gitExecutable,
  );
}

/**
 * Reads the starting revision's blob size for each path (undefined when the
 * revision has no such blob), so the summary can refuse oversized baselines
 * before Git reads them.
 */
async function baselineBlobSizes(
  worktree: VerifiedWorktree,
  revision: string,
  files: readonly string[],
  disabled: readonly string[],
  signal: AbortSignal,
  gitExecutable: string,
): Promise<Map<string, number | undefined>> {
  const sizes = new Map<string, number | undefined>();
  const queried = files.filter((file) => !file.includes('\n'));
  if (queried.length === 0) return sizes;
  const output = await gitOutput(
    worktree,
    [
      '--no-optional-locks',
      ...disabled,
      'cat-file',
      '--batch-check=%(objecttype) %(objectsize)',
    ],
    signal,
    CHANGE_LISTING_BYTES,
    [0],
    gitExecutable,
    Buffer.from(
      queried.map((file) => `${revision}:${file}\n`).join(''),
      'utf8',
    ),
  );
  const lines = output.toString('utf8').split('\n');
  queried.forEach((file, index) => {
    const match = /^blob ([0-9]+)$/.exec(lines[index] ?? '');
    sizes.set(file, match?.[1] === undefined ? undefined : Number(match[1]));
  });
  return sizes;
}

async function listIsolatedChanges(
  worktree: VerifiedWorktree,
  revision: string,
  disabled: readonly string[],
  sparseCheckout: boolean,
  signal: AbortSignal,
  gitExecutable: string,
): Promise<{
  readonly all: readonly RawTrackedChange[];
  readonly untracked: ReadonlySet<string>;
  readonly flagged: ReadonlySet<string>;
}> {
  const trackedFields = nulFields(
    await gitOutput(
      worktree,
      [
        '--no-optional-locks',
        ...disabled,
        'diff',
        '--raw',
        '-z',
        '--no-abbrev',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=dirty',
        '--end-of-options',
        revision,
        '--',
      ],
      signal,
      CHANGE_LISTING_BYTES,
      [0],
      gitExecutable,
    ),
  );
  const byPath = new Map<string, RawTrackedChange>();
  for (let index = 0; index < trackedFields.length; index += 2) {
    const header = trackedFields[index] ?? '';
    const file = trackedFields[index + 1];
    const match =
      /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) ([A-Z])[0-9]*$/.exec(
        header,
      );
    if (!match || !file)
      throw new Error('Isolated workspace changes could not be read.');
    const [, before, after, beforeId, afterId, code] = match;
    const status: RawTrackedChange['status'] =
      code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    const isSubmodule = before === '160000' || after === '160000';
    byPath.set(
      file,
      isSubmodule
        ? {
            path: file,
            status,
            submodule:
              before === '000000'
                ? 'added'
                : after === '000000'
                  ? 'deleted'
                  : 'modified',
          }
        : {
            path: file,
            status,
            ...(beforeId && !ZERO_OBJECT_ID.test(beforeId) ? { beforeId } : {}),
            ...(afterId && !ZERO_OBJECT_ID.test(afterId) ? { afterId } : {}),
          },
    );
  }

  const untrackedFields = nulFields(
    await gitOutput(
      worktree,
      [
        '--no-optional-locks',
        ...disabled,
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ],
      signal,
      CHANGE_LISTING_BYTES,
      [0],
      gitExecutable,
    ),
  );
  const untracked = new Set<string>();
  for (const file of untrackedFields) {
    const existing = byPath.get(file);
    if (existing?.status === 'deleted' && !existing.submodule) {
      // Removed from the index but recreated on disk: the starting copy and
      // the checkout both have it, so it is a modification, diffed as one.
      byPath.set(file, {
        path: file,
        status: 'modified',
        ...(existing.beforeId ? { beforeId: existing.beforeId } : {}),
      });
      continue;
    }
    untracked.add(file);
    if (!existing) byPath.set(file, { path: file, status: 'added' });
  }
  const flagged = new Set<string>();
  for (const entry of await flaggedIndexChanges(
    worktree,
    disabled,
    sparseCheckout,
    signal,
    gitExecutable,
  )) {
    flagged.add(entry.path);
    const existing = byPath.get(entry.path);
    if (!existing || entry.status === 'deleted') {
      byPath.set(entry.path, { path: entry.path, status: entry.status });
    }
  }
  const all = Array.from(byPath.values()).sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  // Git's deletion describes the index, while review and Apply describe the
  // checkout. Ignored files never appear in the untracked listing. Probe every
  // displayed deletion through the confined reader before choosing its status.
  // A zero-byte limit checks presence without spending either content budget;
  // unsafe/oversized entries remain list-only rather than claiming deletion.
  for (
    let index = 0;
    index < Math.max(CHANGE_LIST_FILES, SUMMARY_ANALYZED_FILES);
    index += 1
  ) {
    const entry = all[index];
    if (!entry) break;
    if (
      entry.status !== 'deleted' ||
      entry.submodule ||
      !validIsolatedDelegationPath(entry.path)
    )
      continue;
    signal.throwIfAborted();
    const read = await readConfinedFileSafely(worktree, entry.path, 0);
    if (read.kind !== 'absent') all[index] = { ...entry, status: 'modified' };
  }
  return { all, untracked, flagged };
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const lines = text.split('\n');
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const next = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (bytes + next > maxBytes) break;
    kept.push(line);
    bytes += next;
  }
  return { text: kept.join('\n'), truncated: true };
}

function emptyWorktreeSummary(
  delegationId: string,
  revision: string,
  checkout: 'discarded' | 'missing',
  applyState: ManagedDelegationWorktreeSummary['applyState'],
): ManagedDelegationWorktreeSummary {
  return {
    delegationId,
    checkout,
    startingRevision: revision,
    filesChanged: 0,
    additions: 0,
    deletions: 0,
    commitsAhead: 0,
    untrackedFiles: 0,
    applyState,
    topFiles: [],
    truncated: false,
  };
}

/**
 * Reads bounded, content-free summary statistics from a retained isolated
 * delegate checkout under `directory/worktrees/<delegationId>`.
 */
export async function readIsolatedDelegationWorktreeSummary(options: {
  readonly directory: string;
  readonly delegationId: string;
  readonly revision: string;
  readonly applyState: ManagedDelegationWorktreeSummary['applyState'];
  readonly signal: AbortSignal;
  readonly gitExecutable: string;
  /** Windows: the handle-anchored reader; without it no file bytes are read. */
  readonly confinedReader?: W5ConfinedFileReaderSource;
}): Promise<ManagedDelegationWorktreeSummary> {
  const { directory, delegationId, revision, applyState, signal } = options;
  const gitExecutable = options.gitExecutable;
  if (
    !delegationId ||
    delegationId.includes('/') ||
    delegationId.includes('\\') ||
    !validIsolatedDelegationPath(delegationId) ||
    !OBJECT_ID.test(revision)
  )
    throw new Error("The revision isn't this delegate's starting revision.");
  if (signal.aborted)
    throw new Error('Isolated workspace summary could not be read.');
  if (applyState === 'discarded') {
    return emptyWorktreeSummary(
      delegationId,
      revision,
      'discarded',
      applyState,
    );
  }

  const isolated = path.join(directory, 'worktrees', delegationId);
  let info: Stats;
  try {
    info = await fs.lstat(isolated);
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return emptyWorktreeSummary(
        delegationId,
        revision,
        'missing',
        applyState,
      );
    }
    throw new Error('Isolated workspace summary could not be read.');
  }
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('Isolated workspace summary could not be read.');

  try {
    const worktree = await canonicalDelegationRoot(
      directory,
      delegationId,
      signal,
      options.confinedReader,
    );
    const { disabledFilters: disabled, sparseCheckout } =
      await readRepositoryReadConfig(worktree, signal, gitExecutable);
    const { all, untracked } = await listIsolatedChanges(
      worktree,
      revision,
      disabled,
      sparseCheckout,
      signal,
      gitExecutable,
    );
    const selected = all.slice(0, SUMMARY_ANALYZED_FILES);
    let truncated = all.length > selected.length;

    const candidates: RawTrackedChange[] = [];
    for (const entry of selected) {
      if (entry.submodule || !validIsolatedDelegationPath(entry.path)) {
        truncated = true;
        continue;
      }
      candidates.push(entry);
    }

    // Pair exact staged/committed renames (deleted beforeId === added afterId)
    // before reading file content so unchanged renames report 1 renamed file
    // with 0 additions/deletions and consume zero content budget.
    const exactRenamedPaths = new Set<string>();
    const deletedByOid = new Map<string, string[]>();
    for (const entry of candidates) {
      if (entry.status === 'deleted' && entry.beforeId) {
        const list = deletedByOid.get(entry.beforeId) ?? [];
        list.push(entry.path);
        deletedByOid.set(entry.beforeId, list);
      }
    }
    const fileSummaries: ManagedDelegationWorktreeSummary['topFiles'] = [];
    let pairedRenameCount = 0;
    for (const entry of candidates) {
      if (
        entry.status === 'added' &&
        !untracked.has(entry.path) &&
        entry.afterId
      ) {
        const matchingDeleted = deletedByOid.get(entry.afterId);
        const previousPath = matchingDeleted?.shift();
        if (previousPath !== undefined) {
          exactRenamedPaths.add(previousPath);
          exactRenamedPaths.add(entry.path);
          pairedRenameCount += 1;
          fileSummaries.push({
            path: entry.path,
            additions: 0,
            deletions: 0,
            status: 'renamed',
          });
        }
      }
    }
    const remainingCandidates = candidates.filter(
      (entry) => !exactRenamedPaths.has(entry.path),
    );

    // Preflight baseline blob sizes once so oversized or non-blob baselines
    // (such as a directory replaced by a file) are never opened by Git.
    const baselineTargets = remainingCandidates
      .filter((entry) => !untracked.has(entry.path) && entry.status !== 'added')
      .map((entry) => entry.path);
    const baselines =
      baselineTargets.length > 0
        ? await baselineBlobSizes(
            worktree,
            revision,
            baselineTargets,
            disabled,
            signal,
            gitExecutable,
          )
        : new Map<string, number | undefined>();

    // Compute all summary statistics directly from confined descriptor reads
    // and size-bounded baseline blobs under one aggregate byte budget, never
    // asking Git to reopen checkout paths or expand pathspecs recursively.
    let remaining = SUMMARY_CONTENT_BYTES;
    let additions = 0;
    let deletions = 0;
    const pendingAdded: Array<{
      readonly path: string;
      readonly status: 'added' | 'untracked';
      readonly bytes: Buffer;
    }> = [];
    const pendingDeleted: Array<{
      readonly path: string;
      readonly bytes: Buffer;
    }> = [];
    for (const entry of remainingCandidates) {
      signal.throwIfAborted();
      await yieldEventLoop();
      const summaryStatus:
        | 'added'
        | 'modified'
        | 'deleted'
        | 'renamed'
        | 'untracked' = untracked.has(entry.path) ? 'untracked' : entry.status;

      if (summaryStatus === 'untracked' || summaryStatus === 'added') {
        const checkoutLimit = Math.min(MAX_READ_FILE_BYTES, remaining);
        const read = await readConfinedFileSafely(
          worktree,
          entry.path,
          checkoutLimit,
        );
        if (read.kind !== 'file') {
          truncated = true;
          continue;
        }
        remaining -= read.bytes.length;
        pendingAdded.push({
          path: entry.path,
          status: summaryStatus,
          bytes: read.bytes,
        });
        continue;
      }

      if (summaryStatus === 'deleted') {
        const baselineSize = baselines.get(entry.path);
        if (
          baselineSize === undefined ||
          baselineSize > MAX_READ_FILE_BYTES ||
          baselineSize > remaining
        ) {
          truncated = true;
          continue;
        }
        let beforeBytes: Buffer;
        try {
          beforeBytes = await convertedBlob(
            worktree,
            `${revision}:${entry.path}`,
            disabled,
            signal,
            gitExecutable,
            Math.min(MAX_READ_FILE_BYTES, remaining),
          );
        } catch {
          truncated = true;
          continue;
        }
        remaining -= beforeBytes.length;
        pendingDeleted.push({ path: entry.path, bytes: beforeBytes });
        continue;
      }

      const baselineSize = baselines.get(entry.path);
      if (
        baselineSize !== undefined &&
        (baselineSize > MAX_READ_FILE_BYTES || baselineSize > remaining)
      ) {
        truncated = true;
        continue;
      }
      const checkoutLimit = Math.min(
        MAX_READ_FILE_BYTES,
        remaining - (baselineSize ?? 0),
      );
      if (checkoutLimit < 0) {
        truncated = true;
        continue;
      }
      const read = await readConfinedFileSafely(
        worktree,
        entry.path,
        checkoutLimit,
      );
      if (read.kind === 'unsafe') {
        truncated = true;
        continue;
      }
      const afterBytes = read.kind === 'file' ? read.bytes : Buffer.alloc(0);
      remaining -= afterBytes.length;
      let beforeBytes: Buffer = Buffer.alloc(0);
      if (baselineSize !== undefined) {
        try {
          beforeBytes = await convertedBlob(
            worktree,
            `${revision}:${entry.path}`,
            disabled,
            signal,
            gitExecutable,
            Math.min(MAX_READ_FILE_BYTES, remaining),
          );
        } catch {
          truncated = true;
          continue;
        }
        remaining -= beforeBytes.length;
      }
      const counts = countDiffLines(beforeBytes, afterBytes);
      additions += counts.additions;
      deletions += counts.deletions;
      fileSummaries.push({
        path: entry.path,
        additions: counts.additions,
        deletions: counts.deletions,
        status: summaryStatus,
      });
    }

    // Pair remaining deleted + added buffers as renames (exact content first,
    // then bounded >=50% line-similarity match) within the already-read budget.
    const matchedDeleted = new Set<number>();
    const matchedAdded = new Set<number>();
    const deletedByHash = new Map<string, number[]>();
    pendingDeleted.forEach((entry, index) => {
      const hash = contentHash(entry.bytes);
      const list = deletedByHash.get(hash) ?? [];
      list.push(index);
      deletedByHash.set(hash, list);
    });
    pendingAdded.forEach((entry, addIndex) => {
      if (entry.status !== 'added') return;
      const hash = contentHash(entry.bytes);
      const delIndex = deletedByHash.get(hash)?.shift();
      if (delIndex !== undefined) {
        matchedDeleted.add(delIndex);
        matchedAdded.add(addIndex);
        pairedRenameCount += 1;
        fileSummaries.push({
          path: entry.path,
          additions: 0,
          deletions: 0,
          status: 'renamed',
        });
      }
    });
    const unmatchedDeleted = pendingDeleted
      .map((entry, index) => ({ entry, index }))
      .filter(({ index }) => !matchedDeleted.has(index));
    const unmatchedAdded = pendingAdded
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry, index }) =>
          entry.status === 'added' && !matchedAdded.has(index),
      );
    if (
      unmatchedDeleted.length > 0 &&
      unmatchedAdded.length > 0 &&
      unmatchedDeleted.length * unmatchedAdded.length <= 2500
    ) {
      const pairs: Array<{
        readonly delIndex: number;
        readonly addIndex: number;
        readonly score: number;
      }> = [];
      for (const del of unmatchedDeleted) {
        for (const add of unmatchedAdded) {
          const score = lineSimilarityScore(del.entry.bytes, add.entry.bytes);
          if (score >= 0.5) {
            pairs.push({ delIndex: del.index, addIndex: add.index, score });
          }
        }
      }
      pairs.sort((left, right) => right.score - left.score);
      for (const pair of pairs) {
        if (
          matchedDeleted.has(pair.delIndex) ||
          matchedAdded.has(pair.addIndex)
        ) {
          continue;
        }
        matchedDeleted.add(pair.delIndex);
        matchedAdded.add(pair.addIndex);
        pairedRenameCount += 1;
        const delEntry = pendingDeleted[pair.delIndex];
        const addEntry = pendingAdded[pair.addIndex];
        if (!delEntry || !addEntry) continue;
        const counts = countDiffLines(delEntry.bytes, addEntry.bytes);
        additions += counts.additions;
        deletions += counts.deletions;
        fileSummaries.push({
          path: addEntry.path,
          additions: counts.additions,
          deletions: counts.deletions,
          status: 'renamed',
        });
      }
    }
    pendingAdded.forEach((entry, index) => {
      if (matchedAdded.has(index)) return;
      const fileAdditions = countTextLines(entry.bytes);
      additions += fileAdditions;
      fileSummaries.push({
        path: entry.path,
        additions: fileAdditions,
        deletions: 0,
        status: entry.status,
      });
    });
    pendingDeleted.forEach((entry, index) => {
      if (matchedDeleted.has(index)) return;
      const fileDeletions = countTextLines(entry.bytes);
      deletions += fileDeletions;
      fileSummaries.push({
        path: entry.path,
        additions: 0,
        deletions: fileDeletions,
        status: 'deleted',
      });
    });

    fileSummaries.sort((left, right) => {
      const churn =
        right.additions + right.deletions - left.additions - left.deletions;
      if (churn !== 0) return churn;
      return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
    });
    if (fileSummaries.length > SUMMARY_TOP_FILES) truncated = true;

    const aheadOutput = await gitOutput(
      worktree,
      [
        '--no-optional-locks',
        ...disabled,
        'rev-list',
        '--count',
        '--end-of-options',
        `${revision}..HEAD`,
      ],
      signal,
      128,
      [0],
      gitExecutable,
    );
    const commitsAhead = Number(aheadOutput.toString('ascii').trim());
    if (!Number.isSafeInteger(commitsAhead) || commitsAhead < 0)
      throw new Error('Isolated workspace changes could not be read.');

    let startingSubject: string | undefined;
    try {
      const subjectOutput = await gitOutput(
        worktree,
        [
          '--no-optional-locks',
          ...disabled,
          'show',
          '-s',
          '--no-show-signature',
          '--format=%s',
          '--end-of-options',
          revision,
        ],
        signal,
        4096,
        [0],
        gitExecutable,
      );
      const subject = subjectOutput.toString('utf8').trim();
      if (subject) {
        startingSubject =
          subject.length > SUMMARY_SUBJECT_MAX_CHARS
            ? `${subject.slice(0, SUMMARY_SUBJECT_MAX_CHARS - 1)}…`
            : subject;
      }
    } catch {
      // Optional metadata; omit when unavailable.
    }

    return {
      delegationId,
      checkout: 'retained',
      startingRevision: revision,
      ...(startingSubject ? { startingSubject } : {}),
      filesChanged: Math.max(0, all.length - pairedRenameCount),
      additions,
      deletions,
      commitsAhead,
      untrackedFiles: untracked.size,
      applyState,
      topFiles: fileSummaries.slice(0, SUMMARY_TOP_FILES),
      truncated,
    };
  } catch {
    throw new Error('Isolated workspace summary could not be read.');
  }
}

/**
 * Reads an isolated delegate's changed files and bounded unified diffs from its
 * retained worktree relative to its recorded starting revision.
 */
export async function readIsolatedDelegationChanges(options: {
  readonly directory: string;
  readonly delegationId: string;
  readonly revision: string;
  readonly signal: AbortSignal;
  readonly gitExecutable: string;
  /** Windows: the handle-anchored reader; without it no file bytes are read. */
  readonly confinedReader?: W5ConfinedFileReaderSource;
}): Promise<DelegationWorkspaceChanges> {
  if (
    !validIsolatedDelegationPath(options.delegationId) ||
    !OBJECT_ID.test(options.revision)
  )
    throw new Error("The revision isn't this delegate's starting revision.");

  const gitExecutable = options.gitExecutable;
  const worktree = await canonicalDelegationRoot(
    options.directory,
    options.delegationId,
    options.signal,
    options.confinedReader,
  );
  const { disabledFilters: disabled, sparseCheckout } =
    await readRepositoryReadConfig(worktree, options.signal, gitExecutable);
  const { all, untracked, flagged } = await listIsolatedChanges(
    worktree,
    options.revision,
    disabled,
    sparseCheckout,
    options.signal,
    gitExecutable,
  );
  const shown = all.slice(0, CHANGE_LIST_FILES);
  const result: DelegationWorkspaceChange[] = [];
  let budget = CHANGE_LISTING_DIFF_BYTES;
  let baseBudget = CHANGE_BASE_BYTES;
  let checkoutBudget = CHANGE_CHECKOUT_BYTES;
  const readCheckout = async (
    file: string,
  ): ReturnType<typeof readConfinedFileSafely> => {
    const limit = Math.min(CHANGE_FILE_BYTES, checkoutBudget);
    if (limit <= 0) return { kind: 'unsafe' };
    const read = await readConfinedFileSafely(worktree, file, limit);
    if (read.kind === 'file') checkoutBudget -= read.bytes.length;
    return read;
  };
  const readBase = async (file: string): Promise<Buffer> => {
    const bytes = await convertedBlob(
      worktree,
      `${options.revision}:${file}`,
      disabled,
      options.signal,
      gitExecutable,
      Math.min(CHANGE_FILE_BYTES, baseBudget),
    );
    baseBudget -= bytes.length;
    return bytes;
  };

  for (const entry of shown) {
    options.signal.throwIfAborted();
    await yieldEventLoop();
    if (entry.submodule) {
      result.push({ path: entry.path, change: entry.submodule });
      continue;
    }
    // Preserve list-only entries for protected paths without reading or diffing.
    if (!validIsolatedDelegationPath(entry.path) || budget <= 0) {
      result.push({ path: entry.path, change: entry.status });
      continue;
    }
    const limit = Math.min(CHANGE_DIFF_BYTES, budget);
    let text = '';
    if (untracked.has(entry.path)) {
      const read = await readCheckout(entry.path);
      if (read.kind !== 'file') {
        result.push({ path: entry.path, change: entry.status });
        continue;
      }
      text = buildAddedUnifiedDiff(entry.path, read.bytes);
    } else if (flagged.has(entry.path)) {
      const read = await readCheckout(entry.path);
      if (read.kind === 'unsafe') {
        result.push({ path: entry.path, change: entry.status });
        continue;
      }
      const afterBytes = read.kind === 'file' ? read.bytes : Buffer.alloc(0);
      if (entry.status === 'added') {
        text =
          read.kind === 'file'
            ? buildAddedUnifiedDiff(entry.path, afterBytes)
            : '';
      } else {
        let beforeBytes: Buffer = Buffer.alloc(0);
        try {
          beforeBytes = await readBase(entry.path);
        } catch {
          result.push({ path: entry.path, change: entry.status });
          continue;
        }
        text =
          entry.status === 'deleted'
            ? buildDeletedUnifiedDiff(entry.path, beforeBytes)
            : buildReplacedUnifiedDiff(entry.path, beforeBytes, afterBytes);
      }
    } else {
      // Build the diff from a safe confined read + git-object bytes to prevent
      // the TOCTOU race where git would reopen the working-tree file by path
      // after the nlink check, allowing a hard-link swap to expose a secret.
      if (entry.status === 'deleted') {
        let beforeBytes: Buffer = Buffer.alloc(0);
        try {
          beforeBytes = await readBase(entry.path);
        } catch {
          result.push({ path: entry.path, change: entry.status });
          continue;
        }
        text = buildDeletedUnifiedDiff(entry.path, beforeBytes);
      } else {
        const read = await readCheckout(entry.path);
        if (read.kind === 'unsafe') {
          result.push({ path: entry.path, change: entry.status });
          continue;
        }
        const afterBytes = read.kind === 'file' ? read.bytes : Buffer.alloc(0);
        if (entry.status === 'added') {
          text =
            read.kind === 'file'
              ? buildAddedUnifiedDiff(entry.path, afterBytes)
              : '';
        } else {
          let beforeBytes: Buffer = Buffer.alloc(0);
          try {
            beforeBytes = await readBase(entry.path);
          } catch {
            result.push({ path: entry.path, change: entry.status });
            continue;
          }
          text = buildReplacedUnifiedDiff(entry.path, beforeBytes, afterBytes);
        }
      }
    }
    if (text.includes('\0') || text.length === 0) {
      result.push({ path: entry.path, change: entry.status });
      continue;
    }
    const bounded = truncateUtf8(text, limit);
    budget -= Buffer.byteLength(bounded.text, 'utf8');
    if (bounded.truncated && limit < CHANGE_DIFF_BYTES) budget = 0;
    result.push({
      path: entry.path,
      change: entry.status,
      ...(bounded.text ? { diff: bounded.text } : {}),
      ...(bounded.truncated ? { diffTruncated: true } : {}),
    });
  }

  return {
    files: result,
    ...(all.length > shown.length
      ? { omittedFiles: all.length - shown.length }
      : {}),
  };
}

/** Private typed boundary to the bundled in-process worker. Core validates the
 * retained record/revision and owns apply policy; the worker owns Git and file
 * inspection. Trusted host projection supplies paths only on the worker side.
 * This port is not a separate-process or remotely selectable worker route.
 */
export interface DelegationWorktreeReadWorker {
  summary(
    params: DelegationRevisionParams,
    applyState: ManagedDelegationWorktreeSummary['applyState'],
    signal: AbortSignal,
  ): Promise<ManagedDelegationWorktreeSummary>;
  changes(
    params: DelegationRevisionParams,
    signal: AbortSignal,
  ): Promise<DelegationWorkspaceChanges>;
}

/**
 * The worker's delegation worktree reads; missing validated Git fails closed. On Windows every file read goes
 * through `confinedReader`, the owned-child addon's handle-anchored walk; a
 * host without it answers `capability_unavailable`, so the caller keeps its
 * in-process reader rather than read through pathname checks alone.
 */
export function createDelegationWorktreeReadWorker(host: {
  readonly directory: (scope: DelegationScopeParams) => string;
  readonly gitExecutable: (signal: AbortSignal) => Promise<string>;
  readonly confinedReader?: W5ConfinedFileReaderSource;
}): DelegationWorktreeReadWorker {
  const confinedReader = (): W5ConfinedFileReaderSource | undefined => {
    if (delegationHostOperatingSystem() !== 'win32') return host.confinedReader;
    const reader = host.confinedReader?.() ?? null;
    if (!reader) {
      throw canopyCapabilityUnavailableError(
        'Isolated worktree reads need the confined file reader on Windows.',
      );
    }
    return (): W5ConfinedFileReader => reader;
  };
  return {
    summary: async (params, applyState, signal) => {
      const reader = confinedReader();
      return readIsolatedDelegationWorktreeSummary({
        directory: host.directory(params),
        delegationId: params.delegationId,
        revision: params.revision,
        applyState,
        signal,
        gitExecutable: await host.gitExecutable(signal),
        ...(reader && { confinedReader: reader }),
      });
    },
    changes: async (params, signal) => {
      const reader = confinedReader();
      return readIsolatedDelegationChanges({
        directory: host.directory(params),
        delegationId: params.delegationId,
        revision: params.revision,
        signal,
        gitExecutable: await host.gitExecutable(signal),
        ...(reader && { confinedReader: reader }),
      });
    },
  };
}
