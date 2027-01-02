import type { WorkspaceReadRevisions } from '@canopy/desktop-shared/workspace-read-revisions';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';

interface HeldWorkspaceRevisions {
  workspaceRevisions: WorkspaceReadRevisions | null;
}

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

function isWorkspaceRevisionConflict(error: unknown): boolean {
  const failure = resolveIpcOperationFailure(error);
  return (
    failure?.status === 'conflict' &&
    failure.code === 'core.workspace.revisionConflict'
  );
}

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
          reportClientAppError(reloadError);
        });
      }, 0);
    throw error;
  }
}
