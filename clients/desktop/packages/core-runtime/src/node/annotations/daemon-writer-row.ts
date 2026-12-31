import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { CanopyOperationError } from '../../runtime/errors';
import { evaluateStorageWrite, type StorageOwnershipRow } from '../../storage';
import { readFilesystemWorkspaceIndexEntry } from '../filesystem/scope-reader';
import {
  readWorkspaceIndex,
  type WorkspaceFileRead,
} from '../workspace/read-formats';

export const DAEMON_ANNOTATION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export function isDaemonAnnotationsWriter(
  ownership: readonly StorageOwnershipRow[],
  os: PlatformOperatingSystem,
): boolean {
  return (
    DAEMON_ANNOTATION_WRITE_PLATFORMS[os] &&
    evaluateStorageWrite('file_annotations', 'daemon', ownership).allowed
  );
}

export function isDaemonAnnotationScope(
  projectId: string,
  indexed: boolean,
): boolean {
  return indexed && !isReservedProjectId(projectId);
}

type IndexedProject = 'served' | 'unlisted' | 'refused';

function isMissingEntry(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export async function readIndexedProjects(
  dataRoot: string,
): Promise<((projectId: string) => IndexedProject) | undefined> {
  const workspacesDir = join(dataRoot, 'workspaces');
  const indexPath = join(workspacesDir, 'index.json');
  let dirStats: BigIntStats;
  let fileStats: BigIntStats;
  try {
    dirStats = await lstat(workspacesDir, { bigint: true });
  } catch (error) {
    return isMissingEntry(error) ? () => 'unlisted' : undefined;
  }
  if (!dirStats.isDirectory()) return undefined;
  try {
    fileStats = await lstat(indexPath, { bigint: true });
  } catch (error) {
    return isMissingEntry(error) ? () => 'unlisted' : undefined;
  }
  if (!fileStats.isFile()) return undefined;
  let handle: FileHandle;
  try {
    handle = await open(
      indexPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    return isMissingEntry(error) ? () => 'unlisted' : undefined;
  }
  let raw: string;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return undefined;
    if (
      fileStats.ino !== BigInt(0) &&
      opened.ino !== BigInt(0) &&
      (opened.dev !== fileStats.dev || opened.ino !== fileStats.ino)
    )
      return undefined;
    raw = await handle.readFile('utf8');
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
  const input: WorkspaceFileRead = { state: 'present', raw };
  if (readWorkspaceIndex(input, () => undefined).authority === 'unreadable')
    return undefined;
  return (projectId) => {
    try {
      readFilesystemWorkspaceIndexEntry(projectId, input);
      return 'served';
    } catch (error) {
      return error instanceof CanopyOperationError &&
        error.payload.kind === 'not_found'
        ? 'unlisted'
        : 'refused';
    }
  };
}
