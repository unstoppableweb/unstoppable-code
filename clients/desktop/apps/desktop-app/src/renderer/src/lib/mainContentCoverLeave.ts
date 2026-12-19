/**
 * Any navigation leaves the page covering this window's content area, the
 * docked Orchestrator page or an open live share (CAN-10474): every page
 * request (`pageRequestSeq`, bumped on each request, even for the page
 * already open), and every change of the selected worktree or Cowork chat. A
 * request for the destination that was open before the page covered it
 * counts too: the page covers it. Opening the Orchestrator page leaves a
 * live share.
 *
 * An explicit navigation that changes none of these (a sidebar row for the
 * chat already open under the page, a notification for it) leaves it
 * through `dismissPageLikeViewers`, which every such navigation calls.
 *
 * The pages under the covering page stay mounted (hidden), so no page's
 * teardown changes the selection while it shows.
 */
import { closeLiveShare } from '@/live-share/live-share-viewer-store';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { setMainContentCoverLeaveHandler } from '@/stores/mainContentCover';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';

/** Leaves the docked Orchestrator page and an open live share. */
export function leaveCoveringPages(): void {
  const appAdvisor = useAppAdvisorStore.getState();
  if (appAdvisor.open && appAdvisor.layout === 'docked') {
    appAdvisor.closeDialog();
  }
  closeLiveShare();
}

function selectionKey(selection: WorktreeSelection | null): string | null {
  return selection === null
    ? null
    : `${selection.projectId}/${selection.worktreeId}`;
}

export function installMainContentCoverLeaveOnNavigation(): () => void {
  // Explicit navigations that change nothing (a sidebar row for the chat
  // already open under the page) say so through `dismissPageLikeViewers`.
  const uninstallLeaveHandler =
    setMainContentCoverLeaveHandler(leaveCoveringPages);
  const unsubscribeNavigation = useNavigationStore.subscribe(
    (state, previous): void => {
      if (state.pageRequestSeq !== previous.pageRequestSeq) {
        leaveCoveringPages();
      }
    },
  );
  const unsubscribeSelection = useChatStore.subscribe(
    (state, previous): void => {
      if (
        selectionKey(state.selectedWorktree) !==
        selectionKey(previous.selectedWorktree)
      ) {
        leaveCoveringPages();
      }
    },
  );
  const unsubscribeCoworkEntry = useStandaloneChatStore.subscribe(
    (state, previous): void => {
      if (state.activeWorkEntryId !== previous.activeWorkEntryId) {
        leaveCoveringPages();
      }
    },
  );
  const unsubscribeAppAdvisorDock = useAppAdvisorStore.subscribe(
    (state, previous): void => {
      const docked = state.open && state.layout === 'docked';
      const wasDocked = previous.open && previous.layout === 'docked';
      if (docked && !wasDocked) closeLiveShare();
    },
  );
  return (): void => {
    uninstallLeaveHandler();
    unsubscribeNavigation();
    unsubscribeSelection();
    unsubscribeCoworkEntry();
    unsubscribeAppAdvisorDock();
  };
}
