import { open, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_BYTES_MAX,
  CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_LINES_MAX,
} from '@canopy/protocol/canopy-core';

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
  const realResolved = await safeRealpath(resolved);

  const real = claudeRoot ? await tryRealpath(resolved) : null;
  // The poller opens the path as written, where `..` follows a link's target
  // rather than the checked path, so the Claude root takes none.
  const plain = !filePath.split(/[\\/]/).includes('..');
  if (claudeRoot && plain && real && isInsideRoot(claudeRoot, real))
    return { path: resolved, root: 'claude' };

  // On macOS /tmp is a symlink to /private/tmp, but os.tmpdir() returns
  // /var/folders/.../T/ — a completely different directory.  Allow both.
  const allowedRoots = await Promise.all([
    safeRealpath(resolve(tmpdir())),
    safeRealpath('/tmp'),
    safeRealpath('/private/tmp'),
  ]);
  if (!allowedRoots.some((root) => isInsideRoot(root, realResolved)))
    throw new ActivityOutputPathError();
  return { path: resolved, root: 'temp' };
}

/**
 * The newest lines of `filePath`: its last 1 MiB, at most 5,000 lines, with
 * CRLF read as LF. `truncated` when anything earlier was left out.
 */
export async function readActivityOutputTail(filePath: string): Promise<{
  lines: string[];
  truncated: boolean;
}> {
  const fileStat = await stat(filePath);
  const start = Math.max(
    0,
    fileStat.size - CORE_WORKTREE_ACTIVITY_FULL_OUTPUT_BYTES_MAX,
  );
  const length = fileStat.size - start;
  if (length <= 0) {
    return { lines: [], truncated: false };
  }

  const file = await open(filePath, 'r');
  try {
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
