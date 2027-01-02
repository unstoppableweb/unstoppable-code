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

export const CLAUDE_WORKER_RUNTIME_ROOT_NAME = 'claude-workers';

const DIRECTORY_MODE = 0o700;
const FILE_MODES: Readonly<
  Record<CoreAgentClaudeWorkerRuntimeFile['mode'], number>
> = { private: 0o600, executable: 0o700 };

export class ClaudeWorkerRuntimeMissingError extends Error {
  constructor() {
    super('The Claude worker runtime folder does not exist.');
    this.name = 'ClaudeWorkerRuntimeMissingError';
  }
}

export class ClaudeWorkerRuntimeUnsafePathError extends Error {
  constructor() {
    super('A Claude worker runtime path is not a plain file or folder.');
    this.name = 'ClaudeWorkerRuntimeUnsafePathError';
  }
}

export function claudeWorkerRuntimeRoot(dataRoot: string): string {
  return join(dataRoot, CLAUDE_WORKER_RUNTIME_ROOT_NAME);
}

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
  readonly rows?: readonly StorageOwnershipRow[];
  readonly platform: StorageHostPlatform;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ClaudeWorkerRuntimeCallOptions {
  readonly signal?: AbortSignal;
}

export interface ClaudeWorkerRuntimeFiles {
  create(
    runtimeId: string,
    options?: ClaudeWorkerRuntimeCallOptions,
  ): Promise<string>;
  write(
    runtimeId: string,
    files: readonly CoreAgentClaudeWorkerRuntimeFile[],
    options?: ClaudeWorkerRuntimeCallOptions,
  ): Promise<number>;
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
        const rootState = await plainDirectory(root);
        if (rootState === undefined) return;
        if (!rootState) throw new ClaudeWorkerRuntimeUnsafePathError();
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: options.platform === 'win32' ? 5 : 0,
        });
      });
    },
  };
}
