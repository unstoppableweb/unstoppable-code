import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';

function coversCodeWorkspace(workspaceId: string | undefined): boolean {
  return (
    workspaceId !== undefined &&
    !isBotProjectId(workspaceId) &&
    !isCoworkChatTarget(workspaceId)
  );
}

export function isWorktreeSurfaceCovered(): boolean {
  const archived = useArchivedContainersStore.getState();
  return (
    coversCodeWorkspace(archived.overview?.workspaceId) ||
    coversCodeWorkspace(archived.viewer?.workspaceId)
  );
}

export function subscribeWorktreeSurfaceCover(
  listener: () => void,
): () => void {
  return useArchivedContainersStore.subscribe(listener);
}
