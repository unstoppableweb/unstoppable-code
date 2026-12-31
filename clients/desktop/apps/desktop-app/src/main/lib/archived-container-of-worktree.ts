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
