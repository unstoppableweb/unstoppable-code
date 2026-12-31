import type { AppAdvisorWindowUiState } from '@canopy/desktop-shared/types';

let latestWindowUiState: AppAdvisorWindowUiState = {
  activeWorkEntryId: null,
  activeChatId: null,
  navCollapsed: false,
  settingsModalOpen: false,
  archivedOverviewOpen: false,
  archivedOverviewWorkspaceId: null,
  emptyTrashConfirmationOpen: false,
  emptyTrashRunning: false,
  lastArchivedOverviewRequestId: null,
  lastArchivedOverviewConfirmationOpened: null,
};

export function getLatestAppAdvisorWindowUiState(): AppAdvisorWindowUiState {
  return latestWindowUiState;
}

export function setLatestAppAdvisorWindowUiState(
  state: AppAdvisorWindowUiState,
): void {
  latestWindowUiState = state;
}

/**
 * CAN-9868: a Bot page that reloads, or closes and is made again, has no
 * selection until it reports again, so neither main nor the main window's
 * mirror reads an entry as seen from the old page's report. Its other fields
 * (the shown Bot, an unsent draft) stay until that report.
 */
export function clearLatestAppAdvisorWindowSelection(): AppAdvisorWindowUiState {
  latestWindowUiState = {
    ...latestWindowUiState,
    activeWorkEntryId: null,
    activeChatId: null,
    shownWorkEntryId: null,
  };
  return latestWindowUiState;
}
