import { closeLiveShare } from '@/live-share/live-share-viewer-store';
import {
  isAppAdvisorDocked,
  leaveFirstJobPage,
  useAppAdvisorStore,
} from '@/stores/appAdvisorStore';
import {
  leaveNewBotSetupForDock,
  parkNewBotSetup,
} from '@/stores/newBotSetupStore';
import {
  leaveFirstJobOpening,
  useFirstJobOpeningStore,
} from '@/stores/firstJobOpeningStore';
import { setMainContentCoverLeaveHandler } from '@/stores/mainContentCover';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';

let keepingDock = false;

export function restoreUnderDockedPage(restore: () => void): void {
  keepingDock = true;
  try {
    restore();
  } finally {
    keepingDock = false;
  }
}

export function leaveCoveringPages(): void {
  const appAdvisor = useAppAdvisorStore.getState();
  if (!keepingDock) {
    if (isAppAdvisorDocked(appAdvisor)) appAdvisor.closeDialog();
    else leaveFirstJobPage();
  }
  closeLiveShare();
  parkNewBotSetup();
}

function selectionKey(selection: WorktreeSelection | null): string | null {
  return selection === null
    ? null
    : `${selection.projectId}/${selection.worktreeId}`;
}

export function installMainContentCoverLeaveOnNavigation(): () => void {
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
        leaveNewBotSetupForDock();
        const phase = useFirstJobOpeningStore.getState().opening?.phase;
        if (phase === 'importing' || phase === 'failed') leaveFirstJobOpening();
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
