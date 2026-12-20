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

/*
 * Whether the daemon is file_annotations' writer on a host (CAN-4735). Outside
 * the annotation host, so presence and interface code can ask without
 * importing it.
 */

/** Where the daemon writes annotations once the rows name it. */
export const DAEMON_ANNOTATION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Whether `ownership` makes the daemon file_annotations' writer on `os`. */
export function isDaemonAnnotationsWriter(
  ownership: readonly StorageOwnershipRow[],
  os: PlatformOperatingSystem,
): boolean {
  return (
    DAEMON_ANNOTATION_WRITE_PLATFORMS[os] &&
    evaluateStorageWrite('file_annotations', 'daemon', ownership).allowed
  );
}

/**
 * Whether the daemon serves a scope's annotations at all: a saved project's
 * own scope, listed in the workspace index. A Bot's, the app's own and an
 * unlisted scope stay with Electron main for reads and writes alike, and the
 * owner flip leaves their state files at version 1, so each file keeps one
 * writer.
 */
export function isDaemonAnnotationScope(
  projectId: string,
  indexed: boolean,
): boolean {
  return indexed && !isReservedProjectId(projectId);
}

/**
 * Where the daemon's scope reader places a project in the workspace index
 * (`readFilesystemWorkspaceIndexEntry`), so main and the daemon never
 * disagree: `served`; `unlisted`; or `refused`, when a row it can't read may
 * be the project's (one with its id or with none) or the project is listed
 * twice.
 */
type IndexedProject = 'served' | 'unlisted' | 'refused';

function isMissingEntry(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * Places each project in `<dataRoot>/workspaces/index.json` as the daemon's
 * scope reader does. Both `workspaces` and `index.json` are checked with
 * `lstat` before opening (covering Windows where `O_NOFOLLOW` is absent),
 * opened without following a final link on POSIX, and verified by `dev`/`ino`
 * on the open handle so nothing swaps them between the check and the read. A
 * missing index lists none. A link, anything but a regular file or an
 * unreadable index is `undefined`: the owner flip stops, and Electron main
 * sends a write to the daemon.
 */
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
