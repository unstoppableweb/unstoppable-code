import type {
  ArchivedContainerRestoreResponse,
  ArchivedContainerViewerTab,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useChatStore } from '@/stores/chatStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';

export function openArchivedContainerSurface(
  workspaceId: string,
  containerId: string,
  options?: {
    tab?: ArchivedContainerViewerTab;
    chatId?: string;
    planId?: string;
  },
): void {
  const { openViewer } = useArchivedContainersStore.getState();
  useStandaloneChatStore.getState().closeArchiveOverlay();
  if (workspaceId === APP_ADVISOR_PROJECT_ID) {
    useNavigationStore.getState().openAppAdvisor({
      archivedContainer: { containerId, ...options },
    });
    return;
  }
  if (isCoworkChatTarget(workspaceId)) {
    openViewer(workspaceId, containerId, options);
    useNavigationStore.getState().navigate('chat');
    return;
  }
  useNavigationStore.getState().navigate('main');
  openViewer(workspaceId, containerId, options);
}

export function openArchivedOverviewSurface(workspaceId: string): void {
  const { openOverview } = useArchivedContainersStore.getState();
  useStandaloneChatStore.getState().closeArchiveOverlay();
  if (isBotProjectId(workspaceId)) {
    openOverview(workspaceId);
    return;
  }
  if (isCoworkChatTarget(workspaceId)) {
    openOverview(workspaceId);
    useNavigationStore.getState().navigate('chat');
    return;
  }
  useNavigationStore.getState().navigate('main');
  openOverview(workspaceId);
}

export async function navigateToRestoredContainerDestination(
  workspaceId: string,
  result: ArchivedContainerRestoreResponse,
): Promise<void> {
  const closeViewer = useArchivedContainersStore.getState().closeViewer;
  if (result.kind === 'worktree' && result.restoredWorktreeId !== undefined) {
    const restoredWorktreeId = result.restoredWorktreeId;
    const selectRestored = (): boolean => {
      useChatStore.getState().selectWorktree(workspaceId, restoredWorktreeId);
      const selected = useChatStore.getState().selectedWorktree;
      return (
        selected?.projectId === workspaceId &&
        selected.worktreeId === restoredWorktreeId
      );
    };
    if (!selectRestored()) {
      await useProjectsStore
        .getState()
        .loadProjects({ silent: true })
        .catch(() => undefined);
      selectRestored();
    }
    useNavigationStore.getState().navigate('main');
    closeViewer();
    return;
  }
  if (result.restoredEntryId !== undefined) {
    if (workspaceId === APP_ADVISOR_PROJECT_ID) {
      useNavigationStore
        .getState()
        .openAppAdvisor({ workEntryId: result.restoredEntryId });
      closeViewer();
      return;
    }
    const standaloneStore = useStandaloneChatStore.getState();
    if (standaloneStore.activeChatProjectId === workspaceId) {
      await standaloneStore.refreshWorkEntries(workspaceId);
    }
    await useStandaloneChatStore
      .getState()
      .openWorkEntryFromSidebar(workspaceId, result.restoredEntryId);
    useNavigationStore.getState().navigate('chat');
    closeViewer();
    return;
  }
  closeViewer();
}
