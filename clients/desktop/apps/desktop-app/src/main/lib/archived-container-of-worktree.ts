import { lstat, readFile } from 'node:fs/promises';
import {
  isSavedWorktreeReference,
  worktreeRowFor,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
} from './paths';
import { isErrnoException } from './type-guards';

/** The creation time a container's committed manifest records, if any. */
async function committedCreatedAt(
  workspaceId: string,
  containerId: string,
): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(
      getArchivedContainerManifestPath(workspaceId, containerId),
      'utf8',
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const manifest: unknown = JSON.parse(raw);
    if (typeof manifest !== 'object' || manifest === null) return undefined;
    const createdAt: unknown = Reflect.get(manifest, 'createdAt');
    return typeof createdAt === 'string' ? createdAt : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The container ID that a live or recovering worktree's archive artifacts sit
 * under: its manifest, staged Git descriptor, files-only recovery journal and
 * snapshot refs. An archive writes them under the worktree's ID of its time,
 * so one started before the UUID switch used the old name, which the row
 * keeps as its storage key; one started since uses the UUID.
 *
 * The destructive journal's ID, when the caller holds one for this worktree,
 * names its archive's container. Otherwise the first saved reference with a
 * container directory does, the UUID first; with none it is the worktree ID.
 * An old-name container whose manifest records another creation time is an
 * earlier worktree's archive, never this one's. Archived containers are
 * addressed by their own IDs and never come here.
 */
export async function archivedContainerIdOfWorktree(
  workspaceId: string,
  worktreeId: string,
  journal?: { readonly worktreeId?: string } | null,
): Promise<string> {
  const journalId = journal?.worktreeId;
  if (
    journalId !== undefined &&
    isSavedWorktreeReference(workspaceId, worktreeId, journalId)
  )
    return journalId;
  const createdAt = worktreeRowFor(workspaceId, worktreeId)?.createdAt;
  for (const reference of worktreeSavedReferences(workspaceId, worktreeId)) {
    try {
      await lstat(getArchivedContainerDir(workspaceId, reference));
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
      continue;
    }
    if (reference === worktreeId || createdAt === undefined) return reference;
    const committed = await committedCreatedAt(workspaceId, reference);
    if (committed === undefined || committed === createdAt) return reference;
  }
  return worktreeId;
}
