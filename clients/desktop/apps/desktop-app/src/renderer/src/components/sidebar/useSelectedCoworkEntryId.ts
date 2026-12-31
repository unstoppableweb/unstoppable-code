import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  selectArchivedOverviewWorkspaceForSurface,
  selectArchivedViewerForSurface,
} from '../standalone-chat/coworkArchiveOverlayState';

export function useMorePageOpen(): boolean {
  const onChatPage = useNavigationStore((s) => s.activePage === 'chat');
  return useArchivedContainersStore((s) =>
    onChatPage
      ? selectArchivedViewerForSurface(s.viewer, 'cowork') !== null ||
        selectArchivedOverviewWorkspaceForSurface(s.overview, 'cowork') !== null
      : s.overview !== null || s.viewer !== null,
  );
}

export function useAppAdvisorDockedPageOpen(): boolean {
  return useAppAdvisorStore((s) => s.open && s.layout === 'docked');
}

export function useSelectedCoworkEntryId(
  workspaceId: string | undefined,
): string | null {
  const isActiveWorkspace = useStandaloneChatStore(
    (s) => workspaceId !== undefined && s.activeChatProjectId === workspaceId,
  );
  const onChatPage = useNavigationStore(
    (s) => isActiveWorkspace && s.activePage === 'chat',
  );
  const morePageOpen = useMorePageOpen();
  const dockedPageOpen = useAppAdvisorDockedPageOpen();
  return useStandaloneChatStore((s) => {
    const entryId = s.activeWorkEntryId;
    if (
      !onChatPage ||
      morePageOpen ||
      dockedPageOpen ||
      workspaceId === undefined ||
      s.activeChatProjectId !== workspaceId ||
      entryId === null
    ) {
      return null;
    }
    return s.workEntries.some((entry) => entry.id === entryId) ? entryId : null;
  });
}
