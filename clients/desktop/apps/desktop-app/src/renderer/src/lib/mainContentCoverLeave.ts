/**
 * Any navigation leaves the page covering this window's content area, the
 * docked Orchestrator page, an open live share (CAN-10474) or the New Bot
 * setup (CAN-10611): every page
 * request (`pageRequestSeq`, bumped on each request, even for the page
 * already open), and every change of the selected worktree or Cowork chat. A
 * request for the destination that was open before the page covered it
 * counts too: the page covers it. Opening the Orchestrator page leaves a
 * live share and the New Bot setup.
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
import {
  leaveNewBotSetup,
  leaveNewBotSetupForDock,
} from '@/stores/newBotSetupStore';
import { setMainContentCoverLeaveHandler } from '@/stores/mainContentCover';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';

/** True while a navigation history restore keeps the docked page. */
let keepingDock = false;

/**
 * Runs `restore` without leaving the docked page: navigation history
 * restoring a location that has the page docked over another page restores
 * that page under it, and would otherwise close the dock only to reopen it.
 * `restore` must make its store changes synchronously: the dock is kept only
 * while it runs.
 */
export function restoreUnderDockedPage(restore: () => void): void {
  keepingDock = true;
  try {
    restore();
  } finally {
    keepingDock = false;
  }
}

/**
 * Leaves the docked Orchestrator page, an open live share and the New Bot
 * setup (an uncreated draft is discarded).
 */
export function leaveCoveringPages(): void {
  const appAdvisor = useAppAdvisorStore.getState();
  if (!keepingDock && appAdvisor.open && appAdvisor.layout === 'docked') {
    appAdvisor.closeDialog();
  }
  closeLiveShare();
  leaveNewBotSetup();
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
      if (docked && !wasDocked) {
        closeLiveShare();
        // The setup's own first job docks its Bot; the setup waits under it.
        leaveNewBotSetupForDock();
      }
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
