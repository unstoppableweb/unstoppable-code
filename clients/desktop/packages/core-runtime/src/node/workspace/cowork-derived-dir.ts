import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { IdentifierValidationError, isWorkspaceId } from '../identifiers';
import { filesystemErrorCode } from './cowork-folder';

/*
 * CAN-9912 L6: the `workspace_derived` writer. A Cowork workspace's
 * `derived` folder, `<data>/workspaces/{id}/derived`, sits beside its chat
 * history under the app's own metadata root, never inside the user's folder,
 * for managed and external Cowork workspaces alike. Core-daemon creates it
 * when Electron main's Cowork scaffold asks; main no longer creates it.
 *
 * Only the folder itself is this row's. The rebuildable history index inside
 * it, `derived/history-index.json`, is its own row
 * (`workspace_derived_history_index`), still written by Electron main, which
 * creates the folder on its own before writing it if it is missing.
 */

/** `<data>/workspaces/{id}/derived`, as main's `getWorkspaceDerivedDir`. */
export function coworkDerivedDir(
  dataRoot: string,
  workspaceId: string,
): string {
  return join(dataRoot, 'workspaces', workspaceId, 'derived');
}

/**
 * Creates the workspace's `derived` folder and any missing parent; an
 * existing folder is left as it is. The id is checked first against the W5
 * workspace-id rule (`isWorkspaceId`, which also refuses Windows device names
 * such as `con`), so a malformed one never names a path.
 */
export async function ensureCoworkDerivedDir(
  dataRoot: string,
  workspaceId: string,
): Promise<void> {
  if (!isWorkspaceId(workspaceId))
    throw new IdentifierValidationError('Invalid workspaceId');
  // Start at the daemon's canonical data root. A recursive mkdir would
  // follow an existing link or junction in any of these three positions.
  const derived = coworkDerivedDir(dataRoot, workspaceId);
  const workspace = dirname(derived);
  for (const directory of [dirname(workspace), workspace, derived]) {
    try {
      await mkdir(directory);
    } catch (error) {
      if (filesystemErrorCode(error) !== 'EEXIST') throw error;
      // Concurrent scaffolds may have created the directory first.
      if (!(await lstat(directory)).isDirectory()) throw error;
    }
  }
}
