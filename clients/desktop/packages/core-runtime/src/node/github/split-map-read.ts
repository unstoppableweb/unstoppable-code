import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES,
  CORE_PULL_REQUEST_SPLIT_MAP_FILE_MAX_BYTES,
  CORE_PULL_REQUEST_SPLIT_MAP_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_SPLIT_MAP_SCHEMA_REVISIONS,
  CorePullRequestSplitMapSchema,
  type CorePullRequestSplitMap,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { isValidId } from '../identifiers';
import { renameReplacing } from '../rename-replacing';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

/*
 * `core.pullRequest.splitMap.{read,write,delete}` (CAN-9912 L6): core-daemon is
 * the sole reader and writer of `<data>/workspaces/{}/split-maps/{}.json`
 * (`workspace_split_maps`) on macOS, Linux and Windows. Missing, non-regular,
 * unparseable or non version 1 files answer null on read, while an existing
 * version 1 checkpoint that fails the closed wire schema or exceeds the file
 * size bound fails with `failed_precondition`
 * (`core.pullRequest.splitMap.incompatibleCheckpoint`) so callers never mistake
 * an incompatible checkpoint for an absent map. Writes validate the closed
 * schema and 8 MiB bound, enforce directory/file symlink confinement, and commit
 * atomically via temp file + `renameReplacing`.
 */

/** The largest map file read or written; a larger file fails as incompatible. */
export const SPLIT_MAP_FILE_MAX_BYTES =
  CORE_PULL_REQUEST_SPLIT_MAP_FILE_MAX_BYTES;

export interface SplitMapReadTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface SplitMapWriteInput extends SplitMapReadTarget {
  readonly map: CorePullRequestSplitMap;
}

export type SplitMapMutationRelease = () => void | Promise<void>;

export interface SplitMapReader {
  read(target: SplitMapReadTarget): Promise<CorePullRequestSplitMap | null>;
  write(input: SplitMapWriteInput): Promise<{ readonly written: true }>;
  remove(target: SplitMapReadTarget): Promise<{ readonly deleted: boolean }>;
}

export interface SplitMapReaderOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** Host operating system for Windows-safe atomic rename retries. */
  readonly os?: PlatformOperatingSystem;
  /** The worktree's owned-storage key; defaults to the W5 index lookup. */
  readonly storageKey?: (projectId: string, worktreeId: string) => string;
  /** File read seam for tests; defaults to `node:fs/promises` `readFile`. */
  readonly readText?: (path: string) => Promise<string | null>;
  /**
   * Optional mutation-fence admission hook for writes. Returns a release
   * function called after the atomic rename completes (or fails).
   */
  readonly admitWrite?: (
    target: SplitMapReadTarget,
  ) => Promise<SplitMapMutationRelease> | SplitMapMutationRelease;
  /**
   * Optional mutation-fence admission hook for deletes. Returns a release
   * function called after the confined unlink completes (or fails).
   */
  readonly admitDelete?: (
    target: SplitMapReadTarget,
  ) => Promise<SplitMapMutationRelease> | SplitMapMutationRelease;
}

function incompatibleSplitMapCheckpointError(
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES.incompatibleCheckpoint,
    message,
    retry: { kind: 'never' },
  });
}

function splitMapUnavailableError(
  kind: 'failed_precondition' | 'unavailable',
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      code: CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES.unavailable,
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The legacy reader's acceptance rule (`lib/split-pr-persistence.ts`
 * `isSplitPrMapFile`), kept field for field so both agree on which files
 * hold a map.
 */
function isLegacySplitPrMapFile(
  value: unknown,
): value is { version: 1; map: Record<string, unknown> } {
  if (!isRecord(value) || value.version !== 1) return false;
  const map = value.map;
  return (
    isRecord(map) &&
    map.version === 1 &&
    typeof map.originalPrNumber === 'number' &&
    typeof map.originalPrUrl === 'string' &&
    typeof map.originalBaseBranch === 'string' &&
    typeof map.originalHeadBranch === 'string' &&
    typeof map.originalHeadSha === 'string' &&
    typeof map.integrationBranch === 'string' &&
    typeof map.originalWorktreeId === 'string' &&
    Array.isArray(map.children) &&
    typeof map.status === 'string' &&
    typeof map.createdAt === 'string' &&
    typeof map.updatedAt === 'string'
  );
}

/**
 * Decodes a split map file. Returns null when the file is unparseable JSON or
 * fails the legacy version 1 envelope/field check. When a file passes the
 * legacy check (meaning an existing version 1 checkpoint is present) but fails
 * the closed version 1 wire schema, throws a distinct `failed_precondition`
 * (`core.pullRequest.splitMap.incompatibleCheckpoint`) error instead of
 * returning null so resume and discard never mistake it for a missing map.
 */
export function decodeSplitMapFile(
  text: string,
): CorePullRequestSplitMap | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isLegacySplitPrMapFile(parsed)) return null;
  const map = CorePullRequestSplitMapSchema.safeParse(parsed.map);
  if (!map.success) {
    throw incompatibleSplitMapCheckpointError(
      'The persisted pull request split map checkpoint is incompatible with the current schema.',
    );
  }
  return map.data;
}

async function readBounded(path: string): Promise<string | null> {
  let info: Stats;
  try {
    info = await stat(path);
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
  if (!info.isFile()) return null;
  if (info.size > SPLIT_MAP_FILE_MAX_BYTES) {
    throw incompatibleSplitMapCheckpointError(
      'The persisted pull request split map checkpoint exceeds the maximum supported size.',
    );
  }
  try {
    return await readFile(path, 'utf8');
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function assertConfinedDirectory(
  dirPath: string,
  allowMissing: boolean,
): Promise<boolean> {
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw splitMapUnavailableError(
        'failed_precondition',
        'Split map directory is not a confined directory.',
      );
    }
    return true;
  } catch (error: unknown) {
    if (error instanceof CanopyOperationError) throw error;
    const code = getErrnoCode(error);
    if (allowMissing && (code === 'ENOENT' || code === 'ENOTDIR')) {
      return false;
    }
    throw splitMapUnavailableError(
      'unavailable',
      'Could not inspect the split map directory.',
      error,
    );
  }
}

export function createSplitMapReader(
  options: SplitMapReaderOptions,
): SplitMapReader {
  const storageKey = options.storageKey ?? worktreeStorageKey;
  const readText = options.readText ?? readBounded;
  const os: PlatformOperatingSystem = options.os ?? 'linux';
  const mutationChains = new Map<string, Promise<void>>();

  const withFileLock = async <T>(
    fileKey: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const previous = mutationChains.get(fileKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => current);
    mutationChains.set(fileKey, next);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (mutationChains.get(fileKey) === next) {
        mutationChains.delete(fileKey);
      }
    }
  };

  return {
    async read({ projectId, worktreeId }) {
      let key: string;
      try {
        key = storageKey(projectId, worktreeId);
      } catch {
        return null;
      }
      // A saved storage key is an id too; anything else never names a path.
      if (!isValidId(key)) return null;
      const path = join(
        options.dataRoot,
        'workspaces',
        projectId,
        'split-maps',
        `${key}.json`,
      );
      let text: string | null;
      try {
        text = await readText(path);
      } catch (error: unknown) {
        if (error instanceof CanopyOperationError) throw error;
        throw new CanopyOperationError(
          {
            kind: 'internal',
            message:
              'The persisted pull request split map checkpoint could not be read.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      if (text === null) return null;
      return decodeSplitMapFile(text);
    },

    async write({ projectId, worktreeId, map }) {
      const parsed = CorePullRequestSplitMapSchema.safeParse(map);
      if (!parsed.success) {
        throw incompatibleSplitMapCheckpointError(
          'The pull request split map payload does not match the version 1 schema.',
        );
      }
      const serialized = JSON.stringify(
        { version: 1, map: parsed.data },
        null,
        2,
      );
      if (Buffer.byteLength(serialized, 'utf8') > SPLIT_MAP_FILE_MAX_BYTES) {
        throw incompatibleSplitMapCheckpointError(
          'The pull request split map exceeds the maximum supported size.',
        );
      }

      let key: string;
      try {
        key = storageKey(projectId, worktreeId);
      } catch (error) {
        throw splitMapUnavailableError(
          'failed_precondition',
          'Could not resolve the worktree storage key for this split map.',
          error,
        );
      }
      if (!isValidId(key)) {
        throw splitMapUnavailableError(
          'failed_precondition',
          'Resolved split map storage key is invalid.',
        );
      }

      const fileKey = `${projectId}\0${key}`;
      return withFileLock(fileKey, async () => {
        let release: SplitMapMutationRelease | undefined;
        if (options.admitWrite) {
          try {
            release = await options.admitWrite({ projectId, worktreeId });
          } catch (error: unknown) {
            if (error instanceof CanopyOperationError) throw error;
            throw splitMapUnavailableError(
              'failed_precondition',
              'Could not verify split map write admission for this worktree.',
              error,
            );
          }
        }
        try {
          const workspacesDir = join(options.dataRoot, 'workspaces');
          const workspaceDir = join(workspacesDir, projectId);
          const splitMapsDir = join(workspaceDir, 'split-maps');
          const filePath = join(splitMapsDir, `${key}.json`);

          for (const dirPath of [workspacesDir, workspaceDir, splitMapsDir]) {
            const exists = await assertConfinedDirectory(dirPath, true);
            if (!exists) {
              await mkdir(dirPath, { recursive: false, mode: 0o700 }).catch(
                (error: unknown) => {
                  if (getErrnoCode(error) !== 'EEXIST') throw error;
                },
              );
              await assertConfinedDirectory(dirPath, false);
            }
          }

          try {
            const existing = await lstat(filePath);
            if (existing.isSymbolicLink() || !existing.isFile()) {
              throw splitMapUnavailableError(
                'failed_precondition',
                'Split map path is not a confined regular file.',
              );
            }
          } catch (error: unknown) {
            if (error instanceof CanopyOperationError) throw error;
            if (getErrnoCode(error) !== 'ENOENT') {
              throw splitMapUnavailableError(
                'unavailable',
                'Could not inspect the split map file.',
                error,
              );
            }
          }

          const tmpPath = join(splitMapsDir, `${key}.json.${randomUUID()}.tmp`);
          try {
            await writeFile(tmpPath, serialized, {
              encoding: 'utf8',
              mode: 0o600,
              flag: 'wx',
            });
            await renameReplacing(tmpPath, filePath, { platform: os });
          } catch (error: unknown) {
            await unlink(tmpPath).catch(() => undefined);
            if (error instanceof CanopyOperationError) throw error;
            throw splitMapUnavailableError(
              'unavailable',
              'Could not persist the split map file.',
              error,
            );
          }
          return { written: true as const };
        } finally {
          await release?.();
        }
      });
    },

    async remove({ projectId, worktreeId }) {
      let key: string;
      try {
        key = storageKey(projectId, worktreeId);
      } catch {
        return { deleted: false };
      }
      if (!isValidId(key)) return { deleted: false };

      const fileKey = `${projectId}\0${key}`;
      return withFileLock(fileKey, async () => {
        let release: SplitMapMutationRelease | undefined;
        if (options.admitDelete) {
          try {
            release = await options.admitDelete({ projectId, worktreeId });
          } catch (error: unknown) {
            if (error instanceof CanopyOperationError) throw error;
            throw splitMapUnavailableError(
              'failed_precondition',
              'Could not verify split map delete admission for this worktree.',
              error,
            );
          }
        }
        try {
          const workspacesDir = join(options.dataRoot, 'workspaces');
          const workspaceDir = join(workspacesDir, projectId);
          const splitMapsDir = join(workspaceDir, 'split-maps');
          const filePath = join(splitMapsDir, `${key}.json`);

          for (const dirPath of [workspacesDir, workspaceDir, splitMapsDir]) {
            const exists = await assertConfinedDirectory(dirPath, true);
            if (!exists) return { deleted: false };
          }

          let info: Stats;
          try {
            info = await lstat(filePath);
          } catch (error: unknown) {
            const code = getErrnoCode(error);
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              return { deleted: false };
            }
            throw splitMapUnavailableError(
              'unavailable',
              'Could not inspect the split map file.',
              error,
            );
          }

          if (info.isSymbolicLink() || !info.isFile()) {
            throw splitMapUnavailableError(
              'failed_precondition',
              'Split map path is not a confined regular file.',
            );
          }

          try {
            await unlink(filePath);
            return { deleted: true };
          } catch (error: unknown) {
            if (getErrnoCode(error) === 'ENOENT') {
              return { deleted: false };
            }
            throw splitMapUnavailableError(
              'unavailable',
              'Could not delete the split map file.',
              error,
            );
          }
        } finally {
          await release?.();
        }
      });
    },
  };
}

/** `core.pullRequest.splitMap.{read,write,delete}` for the launching desktop's proven peer. */
export function createCorePullRequestSplitMapModule(
  reader: SplitMapReader,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest.splitMap',
    plane: 'core',
    definitions: {
      queries: CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS,
      instructions: CORE_PULL_REQUEST_SPLIT_MAP_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.pullRequest.splitMap.read': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop reads its pull request split maps.',
            );
          if (!isValidId(params.projectId))
            throw canopyInvalidArgumentError(
              'Invalid projectId: must be lowercase alphanumeric with hyphens',
            );
          if (!isValidId(params.worktreeId))
            throw canopyInvalidArgumentError(
              'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
            );
          if (context.signal.aborted) throw canopyCancelledError();
          const map = await reader.read(params);
          if (context.signal.aborted) throw canopyCancelledError();
          return { map };
        },
      },
      instructions: {
        'core.pullRequest.splitMap.write': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop writes its pull request split maps.',
            );
          if (!isValidId(params.projectId))
            throw canopyInvalidArgumentError(
              'Invalid projectId: must be lowercase alphanumeric with hyphens',
            );
          if (!isValidId(params.worktreeId))
            throw canopyInvalidArgumentError(
              'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
            );
          if (context.signal.aborted) throw canopyCancelledError();
          return reader.write(params);
        },
        'core.pullRequest.splitMap.delete': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller))
            throw canopyPermissionDeniedError(
              'Only the launching desktop deletes its pull request split maps.',
            );
          if (!isValidId(params.projectId))
            throw canopyInvalidArgumentError(
              'Invalid projectId: must be lowercase alphanumeric with hyphens',
            );
          if (!isValidId(params.worktreeId))
            throw canopyInvalidArgumentError(
              'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
            );
          if (context.signal.aborted) throw canopyCancelledError();
          return reader.remove(params);
        },
      },
      streams: {},
    },
    schemaRevisions: CORE_PULL_REQUEST_SPLIT_MAP_SCHEMA_REVISIONS,
  });
}
