import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS,
  CorePullRequestSplitMapSchema,
  type CorePullRequestSplitMap,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { isValidId } from '../identifiers';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';

/*
 * `core.pullRequest.splitMap.read` (CAN-9912 row 21): reads the legacy split
 * map Electron main's split executor writes
 * (`<data>/workspaces/{}/split-maps/{}.json`, `workspace_split_maps`). The
 * daemon never writes it; main stays the single writer until the executor
 * moves (CAN-4737). Like the legacy reader, a missing, unreadable, malformed
 * or non version 1 file answers null rather than an error.
 */

/** The largest map file read; a larger one answers null. */
export const SPLIT_MAP_FILE_MAX_BYTES = 8 * 1024 * 1024;

export interface SplitMapReadTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface SplitMapReader {
  read(target: SplitMapReadTarget): Promise<CorePullRequestSplitMap | null>;
}

export interface SplitMapReaderOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** The worktree's owned-storage key; defaults to the W5 index lookup. */
  readonly storageKey?: (projectId: string, worktreeId: string) => string;
  /** File read seam for tests; defaults to `node:fs/promises` `readFile`. */
  readonly readText?: (path: string) => Promise<string>;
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
 * Decodes a split map file. Null unless it passes the legacy acceptance rule
 * and the closed version 1 wire shape; a file main wrote always passes both,
 * so only a hand-edited or damaged one reads differently from the legacy
 * reader (null here, an unchecked object there).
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
  return map.success ? map.data : null;
}

async function readBounded(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size > SPLIT_MAP_FILE_MAX_BYTES)
    throw new Error('Split map path is not a bounded regular file.');
  return readFile(path, 'utf8');
}

export function createSplitMapReader(
  options: SplitMapReaderOptions,
): SplitMapReader {
  const storageKey = options.storageKey ?? worktreeStorageKey;
  const readText = options.readText ?? readBounded;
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
      let text: string;
      try {
        text = await readText(path);
      } catch {
        return null;
      }
      return decodeSplitMapFile(text);
    },
  };
}

/** `core.pullRequest.splitMap.read` for the launching desktop's proven peer. */
export function createCorePullRequestSplitMapModule(
  reader: SplitMapReader,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest.splitMap',
    plane: 'core',
    definitions: {
      queries: CORE_PULL_REQUEST_SPLIT_MAP_QUERY_DEFINITIONS,
      instructions: {},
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
      instructions: {},
      streams: {},
    },
  });
}
