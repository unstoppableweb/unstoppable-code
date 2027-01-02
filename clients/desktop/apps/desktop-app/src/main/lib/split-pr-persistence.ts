import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  SplitPrMap,
  SplitPrMapFile,
} from '@canopy/desktop-shared/types/github';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_FILE_MAX_BYTES,
  CorePullRequestSplitMapSchema,
} from '@canopy/protocol/canopy-core';
import {
  deleteSplitPrMapFromDaemon,
  readSplitPrMapFromDaemon,
  writeSplitPrMapToDaemon,
} from './daemon-split-pr-map';
import { isMissingFileError } from './fs-utils';
import { getDataDir } from './paths';

export function readSplitPrMap(
  workspaceId: string,
  worktreeId: string,
): Promise<SplitPrMap | null> {
  return readSplitPrMapFromDaemon(workspaceId, worktreeId);
}

export async function writeSplitPrMap(
  workspaceId: string,
  worktreeId: string,
  map: SplitPrMap,
): Promise<boolean> {
  const parsed = CorePullRequestSplitMapSchema.safeParse(map);
  if (!parsed.success) {
    return false;
  }

  const payload: SplitPrMapFile = {
    version: 1,
    map: parsed.data,
  };
  const serialized = JSON.stringify(payload, null, 2);
  if (
    Buffer.byteLength(serialized, 'utf8') >
    CORE_PULL_REQUEST_SPLIT_MAP_FILE_MAX_BYTES
  ) {
    return false;
  }

  try {
    await writeSplitPrMapToDaemon(workspaceId, worktreeId, parsed.data);
    return true;
  } catch {
    return false;
  }
}

export async function deleteSplitPrMapForWorktree(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  let key: string;
  try {
    key = worktreeStorageKey(workspaceId, worktreeId);
  } catch {
    return;
  }
  const filePath = join(
    getDataDir(),
    'workspaces',
    workspaceId,
    'split-maps',
    `${key}.json`,
  );
  try {
    await access(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return;
  }
  await deleteSplitPrMapFromDaemon(workspaceId, worktreeId);
}
