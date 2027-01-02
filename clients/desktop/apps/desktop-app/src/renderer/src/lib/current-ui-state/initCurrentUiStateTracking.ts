import { useBrowserStore } from '@/stores/browserStore';
import { useChatStore } from '@/stores/chatStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';
import { useFileLabelsStore } from '@/stores/fileLabelsStore';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { useNavigationHistoryStore } from '@/stores/navigationHistoryStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useWorkspaceLayoutModeStore } from '@/stores/workspaceLayoutModeStore';
import { chatUiStateInputsChanged } from './chat-ui-state-inputs';
import { throttleTrailing } from './throttle-trailing';

const SIDEBAR_RECOMPUTE_THROTTLE_MS = 100;
const CHAT_CONTENT_RECOMPUTE_THROTTLE_MS = 1_000;

interface RelevantPipelinePauseFacts {
  executionId: string | null;
  stateExists: boolean;
  inputPauseRequiresInput: boolean;
}

function relevantPipelinePauseFacts(
  pipelineRuns: ReturnType<typeof usePipelineRunsStore.getState>,
): RelevantPipelinePauseFacts {
  const selectedWorktree = useChatStore.getState().selectedWorktree;
  const projectId =
    selectedWorktree?.projectId ?? pipelineRuns.currentProjectId;
  const worktreeId =
    selectedWorktree?.worktreeId ?? pipelineRuns.currentWorktreeId;
  const summary =
    pipelineRuns.summaries.find(
      (entry) =>
        entry.project_id === projectId && entry.worktree_id === worktreeId,
    ) ??
    pipelineRuns.summaries.find(
      (entry) =>
        entry.project_id === pipelineRuns.currentProjectId &&
        entry.worktree_id === pipelineRuns.currentWorktreeId,
    );
  if (!summary) {
    return {
      executionId: null,
      stateExists: false,
      inputPauseRequiresInput: false,
    };
  }

  const executionState =
    pipelineRuns.statesById[summary.id] ??
    pipelineRuns.rowStatesById[summary.id];
  return {
    executionId: summary.id,
    stateExists: executionState !== undefined,
    inputPauseRequiresInput:
      executionState?.pending_pauses?.some(
        (pause) => pause.kind === 'input' && pause.request !== undefined,
      ) ?? false,
  };
}

function pipelinePauseFactsChanged(
  left: RelevantPipelinePauseFacts,
  right: RelevantPipelinePauseFacts,
): boolean {
  return (
    left.executionId !== right.executionId ||
    left.stateExists !== right.stateExists ||
    left.inputPauseRequiresInput !== right.inputPauseRequiresInput
  );
}

export function initCurrentUiStateTracking(): () => void {
  let disposed = false;
  let queued = false;
  const recompute = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!disposed) useCurrentUiStateStore.getState().recomputeEnvelope();
    });
  };

  const unsubNav = useNavigationStore.subscribe(recompute);
  const unsubNavigationHistory = useNavigationHistoryStore.subscribe(recompute);
  const throttledChatContentRecompute = throttleTrailing(
    recompute,
    CHAT_CONTENT_RECOMPUTE_THROTTLE_MS,
  );
  const unsubChat = useChatStore.subscribe((state, previousState) => {
    if (chatUiStateInputsChanged(state, previousState)) recompute();
    else throttledChatContentRecompute();
  });
  const unsubFeatureFlags = useFeatureFlagsStore.subscribe(recompute);
  const unsubLabs = useLabsExperimentsStore.subscribe(
    (state, previousState) => {
      if (state.snapshot !== previousState.snapshot) recompute();
    },
  );
  const unsubWorkspaceContext = useWorkspaceContextStore.subscribe(recompute);
  const unsubFileLabels = useFileLabelsStore.subscribe(
    (state, previousState) => {
      if (state.hiddenLabelIds !== previousState.hiddenLabelIds) recompute();
    },
  );
  const unsubTerminal = useTerminalStore.subscribe(recompute);
  const unsubFiles = desktopFileSessionController.subscribe(recompute);
  const unsubProjects = useProjectsStore.subscribe(recompute);
  const unsubStandaloneChats = useStandaloneChatStore.subscribe(
    (state, previous) => {
      if (state.activeChatProjectId !== previous.activeChatProjectId)
        recompute();
    },
  );
  const unsubPipelineRuns = usePipelineRunsStore.subscribe(
    (state, previousState) => {
      const selectionChanged =
        state.currentProjectId !== previousState.currentProjectId ||
        state.currentWorktreeId !== previousState.currentWorktreeId ||
        state.summaries !== previousState.summaries;
      const pauseFactsChanged = pipelinePauseFactsChanged(
        relevantPipelinePauseFacts(previousState),
        relevantPipelinePauseFacts(state),
      );
      if (selectionChanged || pauseFactsChanged) {
        recompute();
      }
    },
  );
  const unsubPanelLayout = usePanelLayoutStore.subscribe(recompute);
  const unsubWorkspaceLayoutMode =
    useWorkspaceLayoutModeStore.subscribe(recompute);
  const unsubBrowser = useBrowserStore.subscribe(recompute);
  const unsubAppAdvisorWindow =
    window.api?.appAdvisor?.onWindowUiStateChanged?.((state) => {
      useCurrentUiStateStore
        .getState()
        .updateSlice(
          'appAdvisor.batchRemovalDialog',
          state.batchRemovalDialog === undefined ||
            state.batchRemovalDialog === null
            ? null
            : { ...state.batchRemovalDialog },
        );
      useCurrentUiStateStore.getState().updateSlice('appAdvisor.window', {
        activeWorkEntryId: state.activeWorkEntryId,
        activeChatId: state.activeChatId,
        shownWorkEntryId: state.shownWorkEntryId ?? null,
        navCollapsed: state.navCollapsed,
        groupEditorId: state.groupEditorId ?? null,
        botId: typeof state.botId === 'string' ? state.botId : null,
        settingsModalOpen: state.settingsModalOpen,
        archivedOverviewOpen: state.archivedOverviewOpen,
        archivedOverviewWorkspaceId: state.archivedOverviewWorkspaceId,
        emptyTrashConfirmationOpen: state.emptyTrashConfirmationOpen,
        emptyTrashRunning: state.emptyTrashRunning,
        lastArchivedOverviewRequestId: state.lastArchivedOverviewRequestId,
        lastArchivedOverviewConfirmationOpened:
          state.lastArchivedOverviewConfirmationOpened,
      });
    }) ?? ((): void => undefined);

  const throttledSidebarRecompute = throttleTrailing(
    recompute,
    SIDEBAR_RECOMPUTE_THROTTLE_MS,
  );
  const unsubSidebar = useSidebarStore.subscribe(throttledSidebarRecompute);

  useCurrentUiStateStore.getState().recomputeEnvelope();

  return (): void => {
    disposed = true;
    unsubNav();
    unsubNavigationHistory();
    unsubChat();
    throttledChatContentRecompute.cancel();
    unsubFeatureFlags();
    unsubLabs();
    unsubWorkspaceContext();
    unsubFileLabels();
    unsubTerminal();
    unsubFiles();
    unsubProjects();
    unsubStandaloneChats();
    unsubPipelineRuns();
    unsubSidebar();
    throttledSidebarRecompute.cancel();
    unsubPanelLayout();
    unsubWorkspaceLayoutMode();
    unsubBrowser();
    unsubAppAdvisorWindow();
  };
}
