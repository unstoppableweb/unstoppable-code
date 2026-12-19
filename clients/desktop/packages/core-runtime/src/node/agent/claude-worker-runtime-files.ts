import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  rename as fsRename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  CoreAgentClaudeWorkerRuntimeIdSchema,
  type CoreAgentClaudeWorkerRuntimeFile,
} from '@canopy/protocol/canopy-core';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import { renameReplacing } from '../rename-replacing';

/*
 * The single writer of `claude_worker_runtime` (CAN-9909 W-a1', folder
 * custody), in the core-daemon process on macOS, Linux and Windows. Each
 * unattended Claude terminal worker Electron main runs gets one folder,
 * `<data>/claude-workers/{runtimeId}`: the daemon resolves and creates it,
 * writes the launch settings, MCP config, hook scripts and transcript cursor
 * Electron main stages, and removes it when the worker settles or retries.
 * Electron main never resolves or writes the folder; it reads the cursor and
 * passes the folder's files to the Claude CLI it launches.
 *
 * Every call is checked against the compiled row first, so nothing is written
 * on a host whose row does not name the daemon. Calls for one worker run one
 * at a time, so a cursor write never lands after the remove that ended it.
 */

export const CLAUDE_WORKER_RUNTIME_ROOT_NAME = 'claude-workers';

const DIRECTORY_MODE = 0o700;
const FILE_MODES: Readonly<
  Record<CoreAgentClaudeWorkerRuntimeFile['mode'], number>
> = { private: 0o600, executable: 0o700 };

/** A write to a folder that was never created, or was removed. */
export class ClaudeWorkerRuntimeMissingError extends Error {
  constructor() {
    super('The Claude worker runtime folder does not exist.');
    this.name = 'ClaudeWorkerRuntimeMissingError';
  }
}

/** A path in the folder that is a link or not the kind it must be. */
export class ClaudeWorkerRuntimeUnsafePathError extends Error {
  constructor() {
    super('A Claude worker runtime path is not a plain file or folder.');
    this.name = 'ClaudeWorkerRuntimeUnsafePathError';
  }
}

export function claudeWorkerRuntimeRoot(dataRoot: string): string {
  return join(dataRoot, CLAUDE_WORKER_RUNTIME_ROOT_NAME);
}

/** A launch attempt's folder; an id that is not a UUID never reaches a path. */
export function claudeWorkerRuntimeDir(
  dataRoot: string,
  runtimeId: string,
): string {
  return join(
    claudeWorkerRuntimeRoot(dataRoot),
    CoreAgentClaudeWorkerRuntimeIdSchema.parse(runtimeId),
  );
}

export interface ClaudeWorkerRuntimeFilesOptions {
  readonly dataRoot: string;
  /** Tests only: the compiled storage rows otherwise. */
  readonly rows?: readonly StorageOwnershipRow[];
  /** Decides a row scoped by platform, and Windows rename retries. */
  readonly platform: StorageHostPlatform;
  /** Tests only: the rename and backoff a replace uses. */
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * A call's abort signal: a call still queued behind another for the same
 * folder, or between two files, stops once its caller's deadline or lease is
 * gone. A filesystem change already issued may have taken effect.
 */
export interface ClaudeWorkerRuntimeCallOptions {
  readonly signal?: AbortSignal;
}

export interface ClaudeWorkerRuntimeFiles {
  /** Creates the folder (kept when it exists) and answers its path. */
  create(
    runtimeId: string,
    options?: ClaudeWorkerRuntimeCallOptions,
  ): Promise<string>;
  /** Replaces each file atomically; the folder must exist. */
  write(
    runtimeId: string,
    files: readonly CoreAgentClaudeWorkerRuntimeFile[],
    options?: ClaudeWorkerRuntimeCallOptions,
  ): Promise<number>;
  /** Removes the folder and everything in it; a missing folder is removed. */
  remove(
    runtimeId: string,
    options?: ClaudeWorkerRuntimeCallOptions,
  ): Promise<void>;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

/** A plain folder, never a link to one; undefined when it is missing. */
async function plainDirectory(path: string): Promise<boolean | undefined> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function ensurePlainDirectory(
  path: string,
  platform: StorageHostPlatform,
): Promise<void> {
  await mkdir(path, { recursive: true, mode: DIRECTORY_MODE });
  if ((await plainDirectory(path)) !== true)
    throw new ClaudeWorkerRuntimeUnsafePathError();
  // The umask may have widened nothing, but an existing folder keeps its mode.
  if (platform !== 'win32') await chmod(path, DIRECTORY_MODE);
}

export function createClaudeWorkerRuntimeFiles(
  options: ClaudeWorkerRuntimeFilesOptions,
): ClaudeWorkerRuntimeFiles {
  const root = claudeWorkerRuntimeRoot(options.dataRoot);
  const tails = new Map<string, Promise<unknown>>();

  const admit = (): void =>
    assertStorageWriteAllowed(
      'claude_worker_runtime',
      'daemon',
      options.rows ?? STORAGE_OWNERSHIP,
      options.platform,
    );

  /**
   * One call per folder at a time, in arrival order; a call whose caller
   * gave up while it waited never starts.
   */
  const serialized = <T>(
    runtimeId: string,
    signal: AbortSignal | undefined,
    run: (dir: string) => Promise<T>,
  ): Promise<T> => {
    const dir = claudeWorkerRuntimeDir(options.dataRoot, runtimeId);
    const previous = tails.get(runtimeId) ?? Promise.resolve();
    const start = (): Promise<T> => {
      signal?.throwIfAborted();
      return run(dir);
    };
    const next = previous.then(start, start);
    const tail = next.catch(() => undefined);
    tails.set(runtimeId, tail);
    void tail.then(() => {
      if (tails.get(runtimeId) === tail) tails.delete(runtimeId);
    });
    return next;
  };

  const writeOne = async (
    dir: string,
    file: CoreAgentClaudeWorkerRuntimeFile,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    const segments = file.path.split('/');
    const name = segments.pop();
    if (name === undefined) throw new ClaudeWorkerRuntimeUnsafePathError();
    let parent = dir;
    for (const segment of segments) {
      parent = join(parent, segment);
      await ensurePlainDirectory(parent, options.platform);
    }
    const mode = FILE_MODES[file.mode];
    const target = join(parent, name);
    const temporary = join(parent, `.${name}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, file.content, {
        encoding: 'utf8',
        mode,
        flag: 'wx',
      });
      if (options.platform !== 'win32') await chmod(temporary, mode);
      // A caller that gave up while the file was staged, or during a Windows
      // rename backoff, publishes nothing.
      const rename = options.rename ?? fsRename;
      await renameReplacing(temporary, target, {
        platform: options.platform,
        rename: (from, to) => {
          signal?.throwIfAborted();
          return rename(from, to);
        },
        ...(options.sleep && { sleep: options.sleep }),
      });
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  };

  return {
    create: async (runtimeId, call) => {
      admit();
      return serialized(runtimeId, call?.signal, async (dir) => {
        await ensurePlainDirectory(root, options.platform);
        await ensurePlainDirectory(dir, options.platform);
        return dir;
      });
    },
    write: async (runtimeId, files, call) => {
      admit();
      return serialized(runtimeId, call?.signal, async (dir) => {
        if ((await plainDirectory(root)) !== true)
          throw new ClaudeWorkerRuntimeMissingError();
        const state = await plainDirectory(dir);
        if (state === undefined) throw new ClaudeWorkerRuntimeMissingError();
        if (!state) throw new ClaudeWorkerRuntimeUnsafePathError();
        for (const file of files) {
          call?.signal?.throwIfAborted();
          await writeOne(dir, file, call?.signal);
        }
        return files.length;
      });
    },
    remove: async (runtimeId, call) => {
      admit();
      return serialized(runtimeId, call?.signal, async (dir) => {
        // Never follow a linked root out of the data folder.
        const rootState = await plainDirectory(root);
        if (rootState === undefined) return;
        if (!rootState) throw new ClaudeWorkerRuntimeUnsafePathError();
        await rm(dir, {
          recursive: true,
          force: true,
          // Windows may hold a just-exited CLI's files for a moment.
          maxRetries: options.platform === 'win32' ? 5 : 0,
        });
      });
    },
  };
}
