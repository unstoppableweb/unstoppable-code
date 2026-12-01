import { useNavigationStore } from '@/stores/navigationStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import {
  selectArchivedOverviewWorkspaceForSurface,
  selectArchivedViewerForSurface,
} from '../standalone-chat/coworkArchiveOverlayState';

/**
 * Whether a More page, or an archived item opened from it, covers the page
 * in front: its More row is then the selection and no chat or worktree row
 * is. On the chat page only a chat project's More page covers the chat; a
 * code project's More page is drawn on the main page and leaves the chat on
 * screen, so it must not clear the chat's selection.
 */
export function useMorePageOpen(): boolean {
  const onChatPage = useNavigationStore((s) => s.activePage === 'chat');
  return useArchivedContainersStore((s) =>
    onChatPage
      ? selectArchivedViewerForSurface(s.viewer, 'cowork') !== null ||
        selectArchivedOverviewWorkspaceForSurface(s.overview, 'cowork') !== null
      : s.overview !== null || s.viewer !== null,
  );
}

/**
 * The Work Entry a cowork workspace's sidebar row shows as selected: the
 * active entry of the active project, on the chat page, once it is in the
 * project's live entry list. Null otherwise.
 *
 * One definition for the row that draws the selection and for the Chats
 * section, which keeps its rows block mounted through a collapse only while
 * the row has a selection to keep.
 */
export function useSelectedCoworkEntryId(
  workspaceId: string | undefined,
): string | null {
  // Read the page only for the active project, so moving to or from the chat
  // page renders no other workspace's row.
  const isActiveWorkspace = useStandaloneChatStore(
    (s) => workspaceId !== undefined && s.activeChatProjectId === workspaceId,
  );
  const onChatPage = useNavigationStore(
    (s) => isActiveWorkspace && s.activePage === 'chat',
  );
  const morePageOpen = useMorePageOpen();
  return useStandaloneChatStore((s) => {
    const entryId = s.activeWorkEntryId;
    if (
      !onChatPage ||
      morePageOpen ||
      workspaceId === undefined ||
      s.activeChatProjectId !== workspaceId ||
      entryId === null
    ) {
      return null;
    }
    return s.workEntries.some((entry) => entry.id === entryId) ? entryId : null;
  });
}
