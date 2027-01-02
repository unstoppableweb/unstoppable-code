import { realpath, realpathSync } from 'node:fs';
import { CanopyOperationError } from '../../runtime/errors';
import { worktreeIdForSavedReference } from '../w5/worktree-storage-keys';

export type WorktreeRootLookup<Ref extends string | undefined = string> = (
  workspaceId: string,
  worktreeRef: Ref,
) => string | undefined | Promise<string | undefined>;

export type WorktreeRootLookupSync = (
  workspaceId: string,
  worktreeRef: string,
) => string | undefined;

function realpathNative(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realpath.native(path, (error, resolved) => {
      if (error) reject(error);
      else resolve(resolved);
    });
  });
}

function unresolved(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message:
        'This worktree could not be resolved, so it is treated as fenced.',
      details: { fence: 'unresolved' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export async function worktreeFenceKey<Ref extends string | undefined = string>(
  workspaceId: string,
  worktreeRef: Ref,
  lookupWorktreeRoot: WorktreeRootLookup<Ref>,
): Promise<string> {
  const root = await lookupWorktreeRoot(workspaceId, worktreeRef);
  if (!root) throw unresolved();
  try {
    return await realpathNative(root);
  } catch (error) {
    throw unresolved(error);
  }
}

export function worktreeFenceKeySync(
  workspaceId: string,
  worktreeRef: string,
  lookupWorktreeRoot: WorktreeRootLookupSync,
): string {
  const root = lookupWorktreeRoot(workspaceId, worktreeRef);
  if (!root) throw unresolved();
  try {
    return realpathSync.native(root);
  } catch (error) {
    throw unresolved(error);
  }
}

export function worktreeDataFenceKey(
  workspaceId: string,
  worktreeId: string,
): string {
  return `data:${workspaceId}/${worktreeIdForSavedReference(workspaceId, worktreeId)}`;
}
