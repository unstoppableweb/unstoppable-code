import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isValidId } from '../identifiers';
import {
  readWorkspaceIndex,
  type WorkspaceIndexRead,
} from '../workspace/read-formats';

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

const indexPathFor = (dataRoot: string): string =>
  join(dataRoot, 'workspaces', 'index.json');

async function readProjects(
  indexPath: string,
): Promise<WorkspaceIndexRead<string>> {
  const raw = await readFile(indexPath, 'utf8');
  return readWorkspaceIndex({ state: 'present', raw }, () => undefined);
}

/** One snapshot per setup. A partial index can confirm only its readable rows. */
export async function readSavedSetupPins(
  dataRoot: string,
  projectIds: readonly string[],
): Promise<string[]> {
  const candidates = [...new Set(projectIds)].filter(
    (id) => isValidId(id) && !isBotProjectId(id),
  );
  if (candidates.length === 0) return [];
  const index = await readProjects(indexPathFor(dataRoot)).catch(() => null);
  if (!index) return [];
  return candidates.filter((id) => index.rawEntriesById.has(id));
}

/**
 * Checks whether `projectId` names a saved local project in
 * `<dataRoot>/workspaces/index.json`, matching Electron main's
 * `savedLocalProjectExists` (never app-managed Bot workspaces).
 *
 * Uses a `(dev, ino, size, mtimeMs)` stat-stamp cache so multi-Bot list calls
 * don't re-read and re-parse `workspaces/index.json` once per pin.
 */
export function createSavedLocalProjectExists(
  dataRoot: string,
): (projectId: string) => Promise<boolean> {
  const indexPath = indexPathFor(dataRoot);
  let cachedStamp: string | null = null;
  let cachedIds: ReadonlySet<string> | null = null;

  return async (projectId: string): Promise<boolean> => {
    if (isBotProjectId(projectId)) return false;
    let beforeStamp: string;
    try {
      const info = await stat(indexPath);
      beforeStamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        cachedStamp = null;
        cachedIds = null;
        return false;
      }
      throw new Error('Saved project inventory could not be read.');
    }

    if (cachedIds !== null && cachedStamp === beforeStamp) {
      return cachedIds.has(projectId);
    }

    let index: WorkspaceIndexRead<string>;
    try {
      index = await readProjects(indexPath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        cachedStamp = null;
        cachedIds = null;
        return false;
      }
      throw new Error('Saved project inventory could not be read.');
    }
    const ids = new Set(index.entries.map((entry) => entry.id));
    if (index.authority === 'unreadable' || index.authority === 'partial') {
      cachedStamp = null;
      cachedIds = null;
      // A partial index still confirms the projects it names. It can't say
      // that another one is gone.
      if (ids.has(projectId)) return true;
      throw new Error('Saved project inventory could not be read.');
    }
    try {
      const after = await stat(indexPath);
      const afterStamp = `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}`;
      if (afterStamp === beforeStamp) {
        cachedStamp = beforeStamp;
        cachedIds = ids;
      } else {
        cachedStamp = null;
        cachedIds = null;
      }
    } catch {
      cachedStamp = null;
      cachedIds = null;
    }
    return ids.has(projectId);
  };
}
