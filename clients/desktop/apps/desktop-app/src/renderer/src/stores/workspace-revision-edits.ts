import type { WorkspaceReadRevisions } from '@canopy/desktop-shared/workspace-read-revisions';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

interface HeldWorkspaceRevisions {
  workspaceRevisions: WorkspaceReadRevisions | null;
}

/**
 * The revision a workspace edit sends (CAN-3798): the one the latest project
 * load published for that workspace, or none. Never a guess: a workspace the
 * load published no revision for is edited unchecked, as before.
 *
 * Sending takes it: the edit's own write moves the revision, and nothing
 * reloads this window after a success, so a second edit of that workspace
 * (even one sent while the first is in flight) goes unchecked instead of
 * refused as a conflict. The next project load publishes it again. Only that
 * workspace's entry goes; the others stay held.
 */
export function takeHeldWorkspaceRevision(
  get: () => HeldWorkspaceRevisions,
  set: (partial: HeldWorkspaceRevisions) => void,
  workspaceId: string,
): { expectedRevision?: number } {
  const revisions = get().workspaceRevisions;
  if (
    !revisions ||
    !Object.prototype.hasOwnProperty.call(revisions.workspaces, workspaceId)
  )
    return {};
  const expectedRevision = revisions.workspaces[workspaceId];
  set({
    workspaceRevisions: {
      ...revisions,
      workspaces: Object.fromEntries(
        Object.entries(revisions.workspaces).filter(
          ([heldId]) => heldId !== workspaceId,
        ),
      ),
    },
  });
  return { expectedRevision };
}

/**
 * Whether main refused the edit because this window's revision is stale. Only
 * the typed failure counts (status and operation code), never its message.
 */
function isWorkspaceRevisionConflict(error: unknown): boolean {
  const failure = resolveIpcOperationFailure(error);
  return (
    failure?.status === 'conflict' &&
    failure.code === 'core.workspace.revisionConflict'
  );
}

/**
 * Runs a workspace edit. When main refuses it as a revision conflict, the
 * original error is rethrown at once, so the caller's own rollback and notice
 * run first, and the projects reload starts on a later task: its rows then
 * replace whatever the rollback left, including when another window saved
 * the same value. Every other failure passes through without a reload.
 */
export async function withRevisionRefresh<T>(
  edit: () => Promise<T>,
  reload: () => Promise<void>,
): Promise<T> {
  try {
    return await edit();
  } catch (error) {
    if (isWorkspaceRevisionConflict(error))
      setTimeout(() => {
        void reload().catch((reloadError: unknown) => {
          // The rollback already ran; record the failed refresh.
          reportClientAppError(reloadError);
        });
      }, 0);
    throw error;
  }
}
