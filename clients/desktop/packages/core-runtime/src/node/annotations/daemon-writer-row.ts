import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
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

/**
 * Where the daemon writes annotations once the rows name it. Windows reads
 * annotations in process and Electron's engine refuses a version 2 file, so
 * Electron main keeps the store there.
 */
export const DAEMON_ANNOTATION_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: false };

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

/**
 * Places each project in `<dataRoot>/workspaces/index.json` as the daemon's
 * scope reader does. The index is opened without following a final link and
 * read from the open handle, so nothing swaps it between a check and the
 * read. A missing index lists none. A link, anything but a regular file or
 * an unreadable index is `undefined`: the owner flip stops, and Electron
 * main sends a write to the daemon.
 */
export async function readIndexedProjects(
  dataRoot: string,
): Promise<((projectId: string) => IndexedProject) | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(
      join(dataRoot, 'workspaces', 'index.json'),
      // Both are undefined on Windows, where the daemon writes no annotations.
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const missing =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT';
    return missing ? () => 'unlisted' : undefined;
  }
  let raw: string;
  try {
    if (!(await handle.stat()).isFile()) return undefined;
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
