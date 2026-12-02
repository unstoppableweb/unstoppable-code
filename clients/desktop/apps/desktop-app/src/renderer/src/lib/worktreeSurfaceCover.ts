import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useSharedContainerReplicasStore } from '@/stores/sharedContainerReplicasStore';

/** Whether an archive page for a code workspace covers its worktree view. */
function coversCodeWorkspace(workspaceId: string | undefined): boolean {
  return (
    workspaceId !== undefined &&
    !isBotProjectId(workspaceId) &&
    !isCoworkChatTarget(workspaceId)
  );
}

/**
 * Whether an overlay covers the worktree view while its task stays selected:
 * the archived overview or viewer of a code workspace, or a shared
 * container's viewer or past shares. The same covers `WorktreeManager`
 * hides the view under (`isWorktreeSurfaceVisible`).
 */
export function isWorktreeSurfaceCovered(): boolean {
  const archived = useArchivedContainersStore.getState();
  const shared = useSharedContainerReplicasStore.getState();
  return (
    coversCodeWorkspace(archived.overview?.workspaceId) ||
    coversCodeWorkspace(archived.viewer?.workspaceId) ||
    shared.viewer !== null ||
    shared.pastSharesOpen
  );
}

/** Calls `listener` on any change to the stores behind the cover. */
export function subscribeWorktreeSurfaceCover(
  listener: () => void,
): () => void {
  const unsubscribeArchived = useArchivedContainersStore.subscribe(listener);
  const unsubscribeShared = useSharedContainerReplicasStore.subscribe(listener);
  return (): void => {
    unsubscribeArchived();
    unsubscribeShared();
  };
}
