import {
  inlineFailure,
  inlineFailureText,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { Button } from '@canopy/ui-shared/primitives/Button';
import {
  ChatComposerShell,
  Heading,
  Surface,
} from '@canopy/ui-shared/components';
import { getPlanModeHintStore } from '@/lib/planModeHint';
import { getGitHubStarPromptStore } from '@/lib/githubStarPrompt';
import { ComposerTipArbiterProvider, Chip } from '@canopy/ui-shared/components';
import {
  isPlanModeReadOnly,
  isGenuinePlanModeUse,
} from '@canopy/ui-shared/lib/plan-mode-suggestion';
import { notifyHomeTaskSent } from '../onboarding-tips/homeSendEvents';
import { HomeWorkspaceReadiness } from './HomeWorkspaceReadiness';
import { useDesktopFilesGuestGate } from '@/hooks/useDesktopFilesGuestGate';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { useComposerMenu } from '@/hooks/useComposerMenu';
import {
  buildComposerCommands,
  getComposerAction,
} from '@/lib/composerCommands';
import {
  requestComposerAction,
  requestModelPickerOpen,
  requestWorkspacePickerOpen,
} from '@/lib/composerShortcutRequests';
import {
  useCallback,
  useId,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { Descendant } from 'slate';
import { Transforms } from 'slate';
import { useShallow } from 'zustand/shallow';
import { useNavigationMode } from '@/stores/navigationModeStore';
import {
  buildEditorValueFromMessage,
  createChatEditor,
  createEmptyValue,
  focusEditor,
  resetEditor,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import {
  DraftComposerEditor,
  PlanModeHint,
  composerDraftContentEquals,
  useComposerDraftRestoration,
  type ComposerDraftSnapshot,
  type PlanModeSuggestion,
} from '@canopy/ui-app';
import {
  COWORK_HOME_WORKTREE_ID,
  hasAnySelections,
  type SlashCommandData,
} from '@canopy/desktop-shared/types';
import {
  CloseMediumIcon,
  ScheduleIcon,
  ChevronDownMediumIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { NewChatModelReplacedNotice } from '@/components/chat/NewChatModelReplacedNotice';
import { useNewChatModelReplacement } from '@/components/chat/useNewChatModelReplacement';
import {
  ComposerDrawer,
  ComposerHeroFrame,
  FirstSendFailedNotice,
  ModelUnavailableNotice,
  Notice,
  NoticeButton,
  Tooltip,
} from '@canopy/ui-shared/components';
import { defaultChatPlaceholder } from '@canopy/ui-shared/lib';
import { signedOutBecameGuest } from '@canopy/desktop-shared/lib/guest-account';
import { DEFAULT_COWORK_WORKSPACE_ID } from '@canopy/protocol/ui-labels';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import {
  getHomeScope,
  resolveHomeContextRebind,
  shouldRebindHomeToContext,
  shouldShowHomeWorkspacePicker,
  useHomeScope,
  useKeepHomeSelectionInScope,
  isHomeCloudTarget,
  type HomeContextRebind,
} from './homeScope';
import { HomeRestoreNotices } from './HomeRestoreNotices';
import { HomeSendErrorBanner } from './HomeSendErrorBanner';
import {
  ComposerVoiceModeFailure,
  VoiceModeViewHost,
  useComposerVoiceMode,
} from '@canopy/ui-app/voice';
import { BrandLogo } from '@/components/BrandLogo';
import { HomeUnavailableProjectNotice } from './HomeUnavailableProjectNotice';
import {
  isHomeSeedFallbackDismissed,
  resolveHomeSeedWorkspace,
  useHomeSeedFallback,
  useHomeSeedFallbackRecovery,
} from './homeSeedFallback';
import {
  homeSeedKey,
  homeSendTargetSessionKey,
  isHomeSendTargetUsable,
  isPersonalDefaultChatsRegistered,
  resolveHomeTargetReadiness,
  useHomeDefaultChatsTarget,
  useHomePendingDeadline,
  waitForHomeDefaultChats,
} from './homeSendTarget';
import {
  installHomeDraftPersistence,
  keepHomeDraftApart,
  outboxCardShowsIn,
} from './homeDraftPersistence';
import {
  useNavigationStore,
  type NavigationPage,
} from '@/stores/navigationStore';
import { useStartupResumeStore } from '@/stores/startupResumeStore';
import { useChatStore } from '@/stores/chatStore';
import { canDiscoverAntigravityDefault } from '@/stores/chat/defaults';
import {
  isHomeAttachmentImportCurrent,
  isHomeSendEnabled,
  resolveHomeAttachmentWorktreeId,
  homeLaunchTargetKey,
  useHomeComposerStore,
  resolveHomeEffectiveProviderType,
  defaultNewWorktreeBaseTarget,
  homeNewWorktreeBaseTargetsEqual,
  homeWorktreeBaseMissing,
  MISSING_HOME_WORKTREE_BASE_MESSAGE,
  isGitHubConnectResumeFresh,
  currentMissingFolderRecovery,
} from '@/stores/homeComposerStore';
import {
  readRemoteControlContext,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';
import {
  requestRecoveryShellSnapshotRefresh,
  useRecoveryShellSnapshotStore,
} from '@/stores/recoveryShellSnapshotStore';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  describeRemoteHostUnavailable,
  homeUnavailableChatMessage,
} from '@/components/background-service/remoteHostNoticeCopy';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  HOME_COMPOSER_KEY,
  markSuggestedPromptInserted,
} from '@/lib/chatMessageSendTelemetry';
import { trackHomeChatSend } from './homeSendTelemetry';
import { FIRST_SEND_FAILED_TITLE } from './homeModelFailureCopy';
import { snapshotHomeTask } from '@/lib/repeat-task-automation/draft';
import { maybeOfferRepeatTaskAutomation } from '@/lib/repeat-task-automation/offer';
import {
  createClipboardAttachments,
  importChatAttachments,
} from '@/lib/chatAttachments';
import {
  EMPTY_ATTACHMENT_ITEMS,
  EMPTY_NOTE_ITEMS,
  EMPTY_PROMPT_ITEMS,
  searchWorkspaceItemMentions,
  searchFileMentions,
  type WorkspaceItemMentionSources,
} from '@/lib/fileMentionSearch';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';
import { useHomeSlashCommands } from '@/hooks/useHomeSlashCommands';
import { getSlashCommandInsertText } from '@/hooks/useSlashCommands';
import {
  INVENTORY_ENABLE_ERROR_COPY,
  inventoryRowNeedsResolution,
} from '@/lib/slashInvocableInventory';
import { useTaskReadyPipelineLauncher } from '@/components/worktree/useTaskReadyPipelineLauncher';
import { TaskReadyPipelineModal } from '@/components/worktree/TaskReadyPipelineModal';
import type { TaskReadyPipelineInsertion } from '@/components/worktree/useTaskReadyPipelineLauncher';
import type { PipelineTriggerModalProps } from '@/components/activity/PipelineTriggerModal';
import { requestPipelineAssistantNewChat } from '@/lib/pipelineAssistantEvents';
import {
  withWorkflowDraftKey,
  workflowEditKey,
} from '@/lib/workflows/edit-target';
import { useWatcherRecipientGroups } from '@/components/watchers/useWatcherRecipientGroups';
import { useCanopyDesktopSuggestedPromptsEnabled } from '@/hooks/useCanopyDesktopSuggestedPromptsEnabled';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { DirectoryPicker } from '@/components/chat/DirectoryPicker';
import { SuggestedPromptChips } from '@/components/suggestions/SuggestedPromptChips';
import { useSuggestedPrompts } from '@/components/suggestions/useSuggestedPrompts';
import type { SuggestedPrompt } from '@/components/suggestions/mcpPromptIndex';
import { HomeBelowComposerGallery } from './HomeBelowComposerGallery';
import { HomeContinueSection } from './HomeContinueSection';
import { isHomeBelowComposerGalleryEnabled } from './home-below-composer-gallery-flag';
import { ModelGatewayKeyBanner } from '@/components/chat/ModelGatewayKeyBanner';
import {
  resolveOrgGatewayAiGatewayId,
  resolveOrgGatewayOrganizationId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { useHomeEffectiveModelSettings } from './useHomeEffectiveModelSettings';
import { HomeWorkspacePicker } from './HomeWorkspacePicker';
import { sendHomeDraftToBot, useHomeBotTarget } from './homeBotTarget';
import { HomeBranchPicker } from './HomeBranchPicker';
import { HomeBaseBranchPicker } from './HomeBaseBranchPicker';
import {
  HomeComposerControls,
  type HomeSendAttempt,
} from './HomeComposerControls';
import { useUnbillableModelSwitch } from '@/lib/unbillableModel';
import { HomeComposerContextRow } from './HomeComposerContextRow';
import { HomeIssueProjectSuggestion } from './HomeIssueProjectSuggestion';
import { HomeLinkTarget } from './HomeLinkTargetChip';
import { useHomeLinkTargetSync } from './homeLinkTargetSync';
import { useHomeLinkProjectPreview } from './homeLinkProjectPreview';
import { HomeMcpSignInStrip } from './HomeMcpSignInStrip';
import {
  buildPipelineTaskText,
  dispatchHomeSend,
  homeDraftIsBeingSent,
  resolveTaskReadyLaunchTarget,
} from './homeSend';
import {
  homeHeadingComposerGap,
  homeWorkspaceSelectedState,
} from './homeGating';
import { useHomeHeading } from './useHomeHeading';
import { useHomeComposerAutofocus } from './useHomeComposerAutofocus';
import { DesktopBillingSetupGate } from '@/components/billing/DesktopBillingSetupGate';
import { useDesktopBillingGate } from '@/hooks/useDesktopBillingReadiness';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';

export interface HomeSurfaceProps {
  variant: 'page' | 'embedded';
  voiceModeHost?: HTMLElement | null;
  allowAutofocus?: boolean;
}

let homeComposerDraftContextKey: string | null = null;

function homeComposerContextKey(
  scopingContext: ReturnType<typeof useSidebarScopingContext>,
): string | null {
  if (scopingContext === undefined) return null;
  return scopingContext.kind === 'personal'
    ? 'personal'
    : `org:${scopingContext.organizationId}`;
}

function readHomeComposerDraft(): ComposerDraftSnapshot {
  const { text, fileReferences } = useHomeComposerStore.getState();
  return { text, fileReferences };
}

function initialHomeComposerEditorValue(
  scopingContext: ReturnType<typeof useSidebarScopingContext>,
): Descendant[] {
  const contextKey = homeComposerContextKey(scopingContext);
  const draft = readHomeComposerDraft();
  const ownedElsewhere =
    draft.text.length > 0 &&
    contextKey !== null &&
    homeComposerDraftContextKey !== null &&
    homeComposerDraftContextKey !== contextKey;
  return ownedElsewhere
    ? createEmptyValue()
    : buildEditorValueFromMessage(draft.text, draft.fileReferences);
}
function readHomeComposerWorkspaceId(): string | null {
  return useHomeComposerStore.getState().workspaceId;
}

function reviewRunSettings(
  attached: TaskReadyPipelineInsertion,
): NonNullable<PipelineTriggerModalProps['initialRunSettings']> {
  const { modelAliasPreferences, preferences, modelConfig } =
    attached.pluginCollectionContext;
  return {
    ...(modelAliasPreferences ? { modelAliasPreferences } : {}),
    pluginCollectionPreferences: preferences,
    ...(modelConfig ? { modelConfig } : {}),
    watcher: attached.watcherSelection,
  };
}

function openNewWorkflowDraft(): void {
  const draft = withWorkflowDraftKey({ kind: 'pipeline', pipelineId: null });
  requestPipelineAssistantNewChat(workflowEditKey(draft));
  useNavigationStore.getState().openWorkflowEdit(draft);
}

function renderVoiceModeProductMark(size: number): ReactNode {
  return <BrandLogo size={size} aria-hidden />;
}

export function HomeSurface(props: HomeSurfaceProps): JSX.Element {
  const content = (
    <ComposerTipArbiterProvider>
      <HomeSurfaceContent {...props} />
    </ComposerTipArbiterProvider>
  );
  if (props.voiceModeHost === undefined) return content;
  return (
    <VoiceModeViewHost
      element={props.voiceModeHost}
      renderProductMark={renderVoiceModeProductMark}
    >
      {content}
    </VoiceModeViewHost>
  );
}

function HomeSurfaceContent({
  variant,
  allowAutofocus = true,
}: HomeSurfaceProps): JSX.Element {
  const composerId = useId();
  const composerActionScope = useMemo(
    () => ({ scope: 'home' as const, composerId }),
    [composerId],
  );
  const [workspaceCommandOpenSignal, setWorkspaceCommandOpenSignal] =
    useState(0);
  const projects = useProjectsStore((s) => s.projects);
  const failedWorkspaceIds = useProjectsStore((s) => s.failedWorkspaceIds);
  const scopingContext = useSidebarScopingContext();
  const homeScope = useHomeScope();
  const projectsHydrated = useProjectsStore(
    (state) => state.hasHydratedProjects,
  );
  const contextHydrated = useWorkspaceContextStore((state) => state.hydrated);
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const contextReady = !orgProjectsEnabled || contextHydrated;
  const scopedWorkspaceId = useStandaloneChatStore(
    (state) => state.scopedWorkspaceId,
  );

  const belowComposerGallery =
    variant === 'page' && isHomeBelowComposerGalleryEnabled();

  const pipelineLauncher = useTaskReadyPipelineLauncher();
  const taskWatcherGroups = useWatcherRecipientGroups();
  const homeBot = useHomeBotTarget();

  const {
    workspaceId,
    mode,
    model,
    thinkingLevel,
    sendError,
    sendErrorChooseModel,
    missingFolderRecovery,
    scheduledSendDraft,
    branchTarget,
    newWorktreeBaseTarget,
    selectedRepoId,
    attachments,
    fileReferences,
    draftGeneration,
    pluginSelections,
    discoveryLoading,
    fileIndex,
    fileIndexLoading,
    linkTargetVisible,
    selectWorkspace,
    setSelectedRepoId,
    setDraft,
    setScheduledSendDraft,
    setSendError,
    loadFileIndex,
  } = useHomeComposerStore(
    useShallow((s) => ({
      workspaceId: s.workspaceId,
      mode: s.mode,
      model: s.model,
      thinkingLevel: s.thinkingLevel,
      sendError: s.sendError,
      sendErrorChooseModel: s.sendErrorChooseModel,
      missingFolderRecovery: currentMissingFolderRecovery(s),
      scheduledSendDraft: s.scheduledSendDraft,
      branchTarget: s.branchTarget,
      newWorktreeBaseTarget: s.newWorktreeBaseTarget,
      selectedRepoId: s.selectedRepoId,
      attachments: s.attachments,
      fileReferences: s.fileReferences,
      draftGeneration: s.draftGeneration,
      pluginSelections: s.pluginSelections,
      discoveryLoading: s.discoveryLoading,
      fileIndex: s.fileIndex,
      fileIndexLoading: s.fileIndexLoading,
      linkTargetVisible:
        s.mode === 'chat' &&
        s.linkTarget.status !== 'idle' &&
        s.linkTarget.status !== 'inactive',
      selectWorkspace: s.selectWorkspace,
      setSelectedRepoId: s.setSelectedRepoId,
      setDraft: s.setDraft,
      setScheduledSendDraft: s.setScheduledSendDraft,
      setSendError: s.setSendError,
      loadFileIndex: s.loadFileIndex,
    })),
  );

  const personalDefaultRegistered = useProjectsStore((state) =>
    isPersonalDefaultChatsRegistered(state.projects),
  );
  const seedFallbackWorkspaceId =
    workspaceId === null
      ? resolveHomeSeedWorkspace(homeScope, null, (id) =>
          isHomeSendTargetUsable(id, failedWorkspaceIds),
        )
      : null;
  const targetUsable = isHomeSendTargetUsable(workspaceId, failedWorkspaceIds);
  const needsPersonalDefaultChats =
    homeScope.defaultCoworkId === DEFAULT_COWORK_WORKSPACE_ID &&
    (workspaceId === DEFAULT_COWORK_WORKSPACE_ID ||
      (workspaceId === null &&
        (seedFallbackWorkspaceId === null ||
          seedFallbackWorkspaceId === DEFAULT_COWORK_WORKSPACE_ID)));
  const defaultChats = useHomeDefaultChatsTarget(needsPersonalDefaultChats);
  const resolvedReadiness = resolveHomeTargetReadiness({
    workspaceId,
    fallbackWorkspaceId: seedFallbackWorkspaceId,
    personalDefaultRegistered,
    defaultChats: defaultChats.state,
    targetUsable,
    hydrated: projectsHydrated,
    contextReady,
  });
  const startupDeadline = useHomePendingDeadline(
    resolvedReadiness === 'pending',
    homeSendTargetSessionKey(),
  );
  const remoteMode = useRemoteControlStore(
    (store) => store.context.mode === 'remote',
  );
  const remoteNotices = useRecoveryShellSnapshotStore(
    (store) => store.remoteNotices,
  );
  const remoteSnapshotFailed = useRecoveryShellSnapshotStore(
    (store) => store.remoteSnapshotFailed,
  );
  const remoteUnavailable =
    remoteMode && remoteSnapshotFailed
      ? describeRemoteHostUnavailable(remoteNotices)
      : null;
  const remoteHostUnavailable = remoteUnavailable !== null;
  const targetReadiness =
    resolvedReadiness === 'pending' &&
    (startupDeadline.expired || remoteHostUnavailable)
      ? 'unavailable'
      : resolvedReadiness;
  const composerDisabled =
    homeBot.pending || (!homeBot.selected && targetReadiness !== 'ready');
  const retrySendTarget = (): void => {
    startupDeadline.retry();
    if (!contextReady) {
      void useWorkspaceContextStore.getState().hydrate();
    }
    const projectsState = useProjectsStore.getState();
    const targetId = workspaceId ?? homeScope.fallbackWorkspaceId;
    if (remoteHostUnavailable) {
      const requestedSnapshotRefresh = requestRecoveryShellSnapshotRefresh();
      if (
        !requestedSnapshotRefresh &&
        projectsState.projectInventoryStatus !== 'loading'
      ) {
        void projectsState.loadProjects({ silent: true });
      }
      return;
    }
    defaultChats.retry();
    if (
      contextReady &&
      targetId !== null &&
      projectsState.failedWorkspaceIds.has(targetId)
    ) {
      if (projectsState.projectInventoryStatus !== 'loading') {
        void projectsState.loadProjects({ silent: true });
      }
    } else if (contextReady && !needsPersonalDefaultChats) {
      void waitForHomeDefaultChats(homeScope.defaultCoworkId);
    }
  };

  const [locateFolder, setLocateFolder] = useState<{
    failure: InlineFailure;
    status: 'opening' | 'failed';
  } | null>(null);
  const locateFolderStatus =
    missingFolderRecovery &&
    locateFolder?.failure === missingFolderRecovery.failure
      ? locateFolder.status
      : null;
  const canLocateFolder =
    readRemoteControlContext().mode !== 'remote' &&
    typeof window.api.chatProject.revealFolderLocation === 'function';
  const locateMissingFolder = (): void => {
    if (!missingFolderRecovery) return;
    const { failure, projectId } = missingFolderRecovery;
    setLocateFolder({ failure, status: 'opening' });
    window.api.chatProject.revealFolderLocation({ projectId }).then(
      () => {
        setLocateFolder((current) =>
          current?.failure === failure ? null : current,
        );
      },
      () => {
        setLocateFolder((current) =>
          current?.failure === failure
            ? { failure, status: 'failed' }
            : current,
        );
      },
    );
  };

  useHomeLinkTargetSync();

  const effectiveSettings = useHomeEffectiveModelSettings(
    workspaceId,
    model,
    thinkingLevel,
  );
  const selectedGatewayOrganizationId = resolveOrgGatewayOrganizationId(
    effectiveSettings.model,
  );
  const selectedAiGatewayId = resolveOrgGatewayAiGatewayId(
    effectiveSettings.model,
  );
  const unbillableModelSwitch = useUnbillableModelSwitch(
    effectiveSettings.model,
  );
  const modelReplacement = useNewChatModelReplacement(
    model === undefined ? effectiveSettings.model : undefined,
  );

  const seedAttemptKey = useRef<string | null>(null);
  const seedKey = homeSeedKey({
    contextKey: JSON.stringify([
      homeSendTargetSessionKey(),
      contextReady,
      startupDeadline.generation,
      scopedWorkspaceId,
    ]),
    fallbackWorkspaceId: seedFallbackWorkspaceId,
    fallbackUsable: seedFallbackWorkspaceId !== null,
    projectCount: projects.length,
    projectIds: projects.map((project) => project.id),
    hydrated: projectsHydrated,
  });
  useEffect(() => {
    if (
      workspaceId !== null ||
      !contextReady ||
      !projectsHydrated ||
      seedAttemptKey.current === seedKey
    )
      return;
    seedAttemptKey.current = seedKey;
    let current = true;
    const session = homeSendTargetSessionKey();
    const selectionGeneration =
      useHomeComposerStore.getState().workspaceSelectionGeneration;
    let preferencesTimer: ReturnType<typeof setTimeout> | undefined;

    void (async (): Promise<void> => {
      let mruWorkspaceId: string | null = null;
      try {
        const preferences = await Promise.race([
          window.api.loadPreferences(),
          new Promise<null>((resolve) => {
            preferencesTimer = setTimeout(() => resolve(null), 1_000);
          }),
        ]);
        mruWorkspaceId = preferences?.lastActiveContext?.workspaceId ?? null;
      } catch (error) {
        reportClientAppError(error);
        mruWorkspaceId = null;
      } finally {
        clearTimeout(preferencesTimer);
      }

      if (
        !current ||
        homeSendTargetSessionKey() !== session ||
        useHomeComposerStore.getState().workspaceSelectionGeneration !==
          selectionGeneration ||
        useHomeComposerStore.getState().workspaceId !== null
      ) {
        return;
      }
      const scope = getHomeScope();
      const seededWorkspaceId = resolveHomeSeedWorkspace(
        scope,
        mruWorkspaceId,
        isHomeSendTargetUsable,
      );

      if (seededWorkspaceId !== null) {
        selectWorkspace(seededWorkspaceId, {
          preserveDraft: true,
          keepBotTarget: true,
        });
        if (
          mruWorkspaceId !== null &&
          seededWorkspaceId !== mruWorkspaceId &&
          !scope.isOutOfScope(mruWorkspaceId) &&
          useProjectsStore.getState().failedWorkspaceIds.has(mruWorkspaceId) &&
          useStandaloneChatStore.getState().scopedWorkspaceId === null &&
          !isHomeSeedFallbackDismissed(mruWorkspaceId)
        ) {
          useHomeComposerStore.getState().setSeedFallback({
            unavailableWorkspaceId: mruWorkspaceId,
            seededWorkspaceId,
          });
        }
      }
    })();
    return (): void => {
      current = false;
      clearTimeout(preferencesTimer);
    };
  }, [seedKey, workspaceId, selectWorkspace, contextReady, projectsHydrated]);

  const editor = useMemo(() => createChatEditor(), []);
  const activePage = useNavigationStore((s) => s.activePage);
  function isSurfaceVisible(page: NavigationPage): boolean {
    return variant === 'page' ? page === 'home' : page === 'main';
  }
  const surfaceVisible = isSurfaceVisible(activePage);
  useEffect(() => {
    if (!surfaceVisible || !workspaceId) return;
    const refreshUnbornSource = (): void => {
      const state = useHomeComposerStore.getState();
      if (
        state.workspaceId === workspaceId &&
        state.branchTargets?.headUnborn === true &&
        state.branchTargetsStatus !== 'loading' &&
        !state.isSending
      )
        void state.loadBranchTargets();
    };
    const stopBranch = window.api.onWorktreeBranchChanged((event) => {
      if (event.projectId === workspaceId) refreshUnbornSource();
    });
    const stopReady = window.api.onWorktreeGitReady((event) => {
      if (event.projectId === workspaceId) refreshUnbornSource();
    });
    window.addEventListener('focus', refreshUnbornSource);
    return (): void => {
      stopBranch();
      stopReady();
      window.removeEventListener('focus', refreshUnbornSource);
    };
  }, [surfaceVisible, workspaceId]);
  const [editorValue, setEditorValue] = useState<Descendant[]>(() =>
    initialHomeComposerEditorValue(scopingContext),
  );
  const restoredDraftRef = useRef<ComposerDraftSnapshot | null>(null);
  const accountEpoch = useWorkspaceContextStore((state) => state.accountEpoch);
  const messageOwner = useWorkspaceContextStore((state) => state.messageOwner);
  const previousAccountRef = useRef({ accountEpoch, messageOwner });
  const previousContextKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const previousAccount = previousAccountRef.current;
    previousAccountRef.current = { accountEpoch, messageOwner };
    const accountReset =
      previousAccount.accountEpoch !== accountEpoch &&
      !(
        signedOutBecameGuest(previousAccount.messageOwner, messageOwner) &&
        composerDraftContentEquals(
          serializeEditorValue(editor.children),
          readHomeComposerDraft(),
        )
      );
    if (accountReset) {
      resetEditor(editor);
      setEditorValue(createEmptyValue());
      homeComposerDraftContextKey = null;
    }
    if (scopingContext === undefined) {
      previousContextKeyRef.current = null;
      return;
    }
    const contextKey =
      scopingContext.kind === 'personal'
        ? 'personal'
        : `org:${scopingContext.organizationId}`;
    const previousContextKey = previousContextKeyRef.current;
    previousContextKeyRef.current = contextKey;
    const composerState = useHomeComposerStore.getState();
    if (composerState.linkContextSwitchPending) {
      homeComposerDraftContextKey = contextKey;
      return;
    }
    if (previousContextKey !== null && previousContextKey !== contextKey) {
      const localDraft = serializeEditorValue(editor.children);
      if (localDraft.text.length > 0 || localDraft.fileReferences.length > 0) {
        restoredDraftRef.current = { text: '', fileReferences: [] };
        resetEditor(editor);
        setEditorValue(createEmptyValue());
      }
    }
    const currentWorkspaceId = composerState.workspaceId;
    const currentStillVisible =
      currentWorkspaceId !== null && homeScope.isInScope(currentWorkspaceId);
    const enteredOrganizationWithPersonalSelection =
      previousContextKey === 'personal' &&
      scopingContext.kind === 'organization' &&
      projects.some(
        (project) =>
          project.id === currentWorkspaceId && project.owner === undefined,
      );
    const draftBelongsToOtherContext =
      composerState.text.length > 0 &&
      homeComposerDraftContextKey !== null &&
      homeComposerDraftContextKey !== contextKey;
    if (
      !shouldRebindHomeToContext({
        previousContextKey,
        contextKey,
        workspaceId: currentWorkspaceId,
        stillVisible: currentStillVisible,
        enteredOrganizationWithPersonalSelection,
        hasDraft: composerState.text.length > 0,
        draftBelongsToOtherContext,
      })
    )
      return;

    const rebind = resolveHomeContextRebind(homeScope);
    if (!accountReset && !homeDraftIsBeingSent()) keepHomeDraftApart();
    selectWorkspace(rebind.workspaceId, { keepBotTarget: true });
    resetEditor(editor);
    setEditorValue(createEmptyValue());
    setDraft({ text: '', fileReferences: [] });
    homeComposerDraftContextKey = null;
  }, [
    accountEpoch,
    messageOwner,
    editor,
    homeScope,
    projects,
    scopingContext,
    selectWorkspace,
    setDraft,
  ]);

  const rebindOutOfScopeSelection = useCallback(
    (rebind: HomeContextRebind): void => {
      if (useHomeComposerStore.getState().linkContextSwitchPending) return;
      if (!homeDraftIsBeingSent() && keepHomeDraftApart()) {
        resetEditor(editor);
        setEditorValue(createEmptyValue());
        setDraft({ text: '', fileReferences: [] });
      }
      selectWorkspace(rebind.workspaceId, { keepBotTarget: true });
    },
    [editor, selectWorkspace, setDraft],
  );
  useKeepHomeSelectionInScope(
    workspaceId,
    rebindOutOfScopeSelection,
    readHomeComposerWorkspaceId,
  );
  const cloudTarget = isHomeCloudTarget(workspaceId);
  const homeVoiceMode = useComposerVoiceMode(null, !cloudTarget);
  const showsRestoreNotices = useHomeComposerStore(
    (state) =>
      state.restoreNotice !== null ||
      state.keptDrafts.length > 0 ||
      state.outboxCards.some((card) =>
        outboxCardShowsIn(card, state.workspaceId),
      ),
  );
  useEffect(() => {
    installHomeDraftPersistence();
  }, []);
  useEffect(() => {
    if (!cloudTarget) return;
    const store = useHomeComposerStore.getState();
    if (store.mode === 'pipeline') store.setMode('chat');
  }, [cloudTarget, mode]);

  function handleEditorChange(value: Descendant[]): void {
    setEditorValue(value);
    const serialized = serializeEditorValue(value);
    const restoredDraft = restoredDraftRef.current;
    restoredDraftRef.current = null;
    if (
      restoredDraft !== null &&
      composerDraftContentEquals(serialized, restoredDraft)
    )
      return;
    if (composerDraftContentEquals(serialized, readHomeComposerDraft())) return;
    if (!isSurfaceVisible(useNavigationStore.getState().activePage)) return;
    setDraft(serialized);
    homeComposerDraftContextKey =
      serialized.text.length === 0
        ? null
        : scopingContext?.kind === 'organization'
          ? `org:${scopingContext.organizationId}`
          : scopingContext?.kind === 'personal'
            ? 'personal'
            : null;
  }

  function handleEditorExternallyChanged(): void {
    if (!isSurfaceVisible(useNavigationStore.getState().activePage)) return;
    const value = structuredClone(editor.children);
    setEditorValue(value);
    const serialized = serializeEditorValue(value);
    setDraft(serialized);
    homeComposerDraftContextKey =
      serialized.text.length === 0
        ? null
        : scopingContext?.kind === 'organization'
          ? `org:${scopingContext.organizationId}`
          : scopingContext?.kind === 'personal'
            ? 'personal'
            : null;
    focusEditor(editor);
  }

  const [hintDraftRevision, setHintDraftRevision] = useState(0);
  function handleInsertCommandText(text: string): void {
    setHintDraftRevision((revision) => revision + 1);
    resetEditor(editor);
    if (text) {
      Transforms.insertText(editor, text);
    }
    handleEditorExternallyChanged();
  }

  const pendingHomeComposerText = useNavigationStore(
    (s) => s.pendingHomeComposerText,
  );
  const consumedHomeComposerNonceRef = useRef(0);
  const billingSendGuardRef = useRef<(() => boolean) | null>(null);
  useLayoutEffect(() => {
    if (variant !== 'page' || !pendingHomeComposerText) return;
    if (consumedHomeComposerNonceRef.current === pendingHomeComposerText.nonce)
      return;
    consumedHomeComposerNonceRef.current = pendingHomeComposerText.nonce;
    handleInsertCommandText(pendingHomeComposerText.text);
    useNavigationStore.getState().consumeHomeComposerTextRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [variant, pendingHomeComposerText]);

  const syncWorkspaceDefaultPluginSelections = useHomeComposerStore(
    (s) => s.syncWorkspaceDefaultPluginSelections,
  );
  const taskPlanPreset = useHomeComposerStore((s) => s.pendingTaskPlanPreset);
  const attachingWorkflow = pipelineLauncher.ctx?.purpose === 'attach';
  const modalPreset = attachingWorkflow ? null : taskPlanPreset;
  const attachOpenedForRef = useRef<string | null>(null);
  const liveAttachScope = useHomeComposerStore(
    (state) => `${homeLaunchTargetKey(state)}#${accountEpoch}`,
  );
  const closeWorkflowDialog = pipelineLauncher.close;
  useEffect(() => {
    if (attachingWorkflow && attachOpenedForRef.current !== liveAttachScope)
      closeWorkflowDialog();
  }, [attachingWorkflow, liveAttachScope, closeWorkflowDialog]);
  const workspaceDefaultsKey = useProjectsStore((s): string | null => {
    if (!workspaceId) return null;
    const project = s.projects.find((p) => p.id === workspaceId);
    return project?.defaultPluginSelections
      ? JSON.stringify(project.defaultPluginSelections)
      : null;
  });
  useEffect(() => {
    syncWorkspaceDefaultPluginSelections();
  }, [workspaceDefaultsKey, workspaceId, syncWorkspaceDefaultPluginSelections]);
  const suggestionSelections = pluginSelections;
  useComposerDraftRestoration({
    editor,
    active: surfaceVisible,
    resetRevision: draftGeneration,
    readDraft: readHomeComposerDraft,
    onRestore: (value, draft): void => {
      restoredDraftRef.current = draft;
      setEditorValue(value);
    },
  });
  useHomeComposerAutofocus(
    editor,
    allowAutofocus && surfaceVisible && variant === 'page',
  );
  const suggestedPromptsFlagEnabled = useCanopyDesktopSuggestedPromptsEnabled();
  const { prompts: suggestedPrompts } = useSuggestedPrompts(
    !suggestedPromptsFlagEnabled ||
      composerDisabled ||
      !surfaceVisible ||
      belowComposerGallery
      ? null
      : suggestionSelections,
    { surface: 'home', seedKey: 'home', holdAcrossMounts: true },
  );

  function handleSelectSuggestedPrompt(prompt: SuggestedPrompt): void {
    handleInsertCommandText(prompt.text);
    markSuggestedPromptInserted(HOME_COMPOSER_KEY);
  }

  const filesGuestGate = useDesktopFilesGuestGate(
    `${workspaceId}/${JSON.stringify(branchTarget)}`,
    { requireAccount: false },
  );
  const fileTypeaheadEnabled =
    Boolean(workspaceId) && !composerDisabled && !cloudTarget;
  useEffect(() => {
    if (!fileTypeaheadEnabled || !workspaceId) {
      return;
    }
    const itemsStore = useWorkspaceItemsStore.getState();
    void itemsStore.loadNotes(workspaceId);
    void itemsStore.loadPrompts(workspaceId);
    if (
      filesGuestGate.status === 'signed-in' &&
      isCoworkChatTarget(workspaceId)
    ) {
      void itemsStore.loadAttachments(
        workspaceId,
        COWORK_HOME_WORKTREE_ID,
        filesGuestGate.captureAccess(),
      );
    }
  }, [fileTypeaheadEnabled, workspaceId, filesGuestGate]);
  const workspaceItemSources = useWorkspaceItemsStore(
    useShallow((s): WorkspaceItemMentionSources => {
      if (!workspaceId) {
        return {
          notes: EMPTY_NOTE_ITEMS,
          prompts: EMPTY_PROMPT_ITEMS,
          attachments: EMPTY_ATTACHMENT_ITEMS,
        };
      }
      return {
        notes: s.notes[workspaceId] ?? EMPTY_NOTE_ITEMS,
        prompts: s.prompts[workspaceId] ?? EMPTY_PROMPT_ITEMS,
        attachments:
          filesGuestGate.status === 'signed-in' &&
          isCoworkChatTarget(workspaceId)
            ? (s.attachments[`${workspaceId}/${COWORK_HOME_WORKTREE_ID}`] ??
              EMPTY_ATTACHMENT_ITEMS)
            : EMPTY_ATTACHMENT_ITEMS,
      };
    }),
  );
  const workspaceItemSearch = useCallback(
    (query: string) => searchWorkspaceItemMentions(query, workspaceItemSources),
    [workspaceItemSources],
  );

  const branchTargetKey =
    branchTarget.kind === 'worktree'
      ? `worktree:${branchTarget.worktreeId}`
      : branchTarget.kind === 'branch'
        ? `branch:${branchTarget.branchName}:${String(branchTarget.isRemote)}`
        : 'new-worktree';
  useEffect(() => {
    if (!workspaceId) return;
    void loadFileIndex();
  }, [workspaceId, branchTargetKey, selectedRepoId, loadFileIndex]);

  const {
    commands: slashCommands,
    isRefreshing: slashCommandsRefreshing,
    isCodex: isCodexProvider,
    runInventoryCommand,
    reloadInventory,
  } = useHomeSlashCommands();

  const composerMenu = useComposerMenu(editor, {
    enabled: !composerDisabled,
    dollar: isCodexProvider,
    scopeKey: `${workspaceId}/${selectedRepoId}/${JSON.stringify(branchTarget)}/${mode}`,
    onChange: handleEditorExternallyChanged,
  });
  const composerMenuOpen = composerMenu.open;
  useEffect(() => {
    if (composerMenuOpen) void reloadInventory();
  }, [composerMenuOpen, reloadInventory]);
  const searchComposerFiles = useCallback(
    (query: string) =>
      fileTypeaheadEnabled
        ? [
            ...searchFileMentions(query, fileIndex ?? [], 50),
            ...workspaceItemSearch(query),
          ]
        : [],
    [fileTypeaheadEnabled, fileIndex, workspaceItemSearch],
  );

  const composerCommands = useMemo(
    () =>
      buildComposerCommands(slashCommands, {
        home: true,
        fast: isCodexProvider,
      }),
    [slashCommands, isCodexProvider],
  );

  const selectedWorkspace = workspaceId
    ? projects.find((project) => project.id === workspaceId)
    : undefined;
  const homeTargetKind = homeBot.selected
    ? 'bot'
    : selectedWorkspace?.type === 'cowork'
      ? 'cowork'
      : branchTarget.kind;
  const navigationMode = useNavigationMode();
  const branchPickerRevealed = useHomeComposerStore(
    (s) => s.branchPickerRevealed,
  );
  useEffect(() => {
    useHomeComposerStore.getState().setBranchPickerRevealed(false);
  }, [navigationMode]);
  const pendingBranchPickerRequest = useHomeComposerStore(
    (s) => s.pendingBranchPickerRequest,
  );
  useEffect(() => {
    if (pendingBranchPickerRequest && navigationMode === 'work') {
      useHomeComposerStore.getState().setBranchPickerRevealed(true);
    }
  }, [pendingBranchPickerRequest, navigationMode]);
  const hasBranchPickerWorkspace = useMemo(() => {
    const project = projects.find((p) => p.id === workspaceId);
    return project !== undefined && project.type !== 'cowork';
  }, [projects, workspaceId]);
  const showBranchPicker =
    hasBranchPickerWorkspace &&
    (navigationMode === 'code' || branchPickerRevealed);
  const canRevealBranchPicker = hasBranchPickerWorkspace && !showBranchPicker;
  const collapsedBaseBranchName = useHomeComposerStore((s) => {
    if (!s.branchTargets) return null;
    const base = defaultNewWorktreeBaseTarget(s.branchTargets);
    return base?.kind === 'branch' ? base.branchName : null;
  });
  const collapsedBranchSummary = collapsedBaseBranchName
    ? `New branch from ${collapsedBaseBranchName}`
    : 'New branch';
  const showNewWorktreeBasePicker =
    selectedWorkspace?.type === 'single-repo' &&
    branchTarget.kind === 'new-worktree' &&
    showBranchPicker;
  const hiddenPickerNeedsReset =
    selectedWorkspace !== undefined &&
    selectedWorkspace.type !== 'cowork' &&
    !showBranchPicker;
  const selectedWorkspaceType = selectedWorkspace?.type;
  useEffect(() => {
    if (!hiddenPickerNeedsReset) return;
    const store = useHomeComposerStore.getState();
    if (store.branchTarget.kind !== 'new-worktree') {
      store.setBranchTarget({ kind: 'new-worktree' });
    }
    if (selectedWorkspaceType === 'single-repo' && store.branchTargets) {
      const defaultBase = defaultNewWorktreeBaseTarget(store.branchTargets);
      if (
        defaultBase !== null &&
        store.newWorktreeBaseTarget !== null &&
        !homeNewWorktreeBaseTargetsEqual(
          store.newWorktreeBaseTarget,
          defaultBase,
        )
      ) {
        store.setNewWorktreeBaseTarget(defaultBase);
      }
    }
  }, [
    hiddenPickerNeedsReset,
    selectedWorkspaceType,
    branchTarget.kind,
    newWorktreeBaseTarget,
  ]);
  const startupResumeOffer = useStartupResumeStore((s) => s.offer);
  const [continueVisible, setContinueVisible] = useState(false);
  useCurrentUiStateReporter('home.surface', {
    variant,
    workspaceSelected: Boolean(workspaceId),
    ...(workspaceId ? { workspaceId } : {}),
    ...(selectedWorkspace
      ? {
          workspaceName: getWorkspaceDisplayName(selectedWorkspace),
          workspaceType: selectedWorkspace.type,
        }
      : {}),
    mode,
    targetKind: homeTargetKind,
    ...(branchTarget.kind === 'branch'
      ? { branchName: branchTarget.branchName }
      : {}),
    ...(branchTarget.kind === 'worktree'
      ? { worktreeId: branchTarget.worktreeId }
      : {}),
    ...(branchTarget.kind === 'pr' ? { prNumber: branchTarget.number } : {}),
    ...(branchTarget.kind === 'issue'
      ? {
          issueIdentifier: branchTarget.identifier,
          issueProviderId: branchTarget.providerId,
        }
      : {}),
    ...(selectedRepoId ? { workingDirectoryRepoId: selectedRepoId } : {}),
    attachmentCount: attachments.length,
    fileReferenceCount: fileReferences.length,
    scheduledDraft: Boolean(scheduledSendDraft),
    pluginSelectionsActive: pluginSelections
      ? hasAnySelections(pluginSelections)
      : false,
    discoveryLoading,
    fileIndexLoading,
    sendErrorVisible: Boolean(sendError),
    inlineSlashMenuOpen: composerMenu.open,
    startupResumeOfferVisible: continueVisible && startupResumeOffer !== null,
    ...(continueVisible && startupResumeOffer
      ? { startupResumeOfferKind: startupResumeOffer.kind }
      : {}),
  });

  function selectSlashCommand(
    cmd: SlashCommandData,
    onInsertDiscovered: () => void,
    onInsertResolved: (text: string) => void,
  ): void {
    if ('disabledReason' in cmd && cmd.disabledReason !== undefined) return;
    const action = getComposerAction(cmd);
    if (action) {
      if (action === 'help' || action === 'commands') {
        composerMenu.consumeTrigger();
        composerMenu.onOpenChange(true);
      } else if (action === 'workspace' && showWorkspacePicker) {
        setWorkspaceCommandOpenSignal((signal) => signal + 1);
        composerMenu.consumeTrigger();
      } else if (requestComposerAction(composerActionScope, action)) {
        composerMenu.consumeTrigger();
      } else {
        setSendError('This action is unavailable in this composer.');
      }
      handleEditorExternallyChanged();
      return;
    }
    if (!inventoryRowNeedsResolution(cmd)) {
      onInsertDiscovered();
      return;
    }
    const entry = cmd.inventoryEntry;
    if (!entry) {
      setSendError(INVENTORY_ENABLE_ERROR_COPY);
      return;
    }
    void runInventoryCommand(entry, onInsertResolved);
  }

  function handlePopupSelectCommand(cmd: SlashCommandData): void {
    const insert = (text: string): void => {
      composerMenu.insertCommandText(text);
      handleEditorExternallyChanged();
    };
    selectSlashCommand(
      cmd,
      () => insert(getSlashCommandInsertText(cmd)),
      insert,
    );
  }

  function handleEditorPaste(event: ClipboardEvent<HTMLDivElement>): void {
    const items = event.clipboardData?.items;
    if (!items || !Array.from(items).some((item) => item.kind === 'file'))
      return;
    if (homeBot.selected) {
      event.preventDefault();
      event.stopPropagation();
      setSendError('To attach files, choose Chats or a project.');
      return;
    }
    if (isHomeCloudTarget(useHomeComposerStore.getState().workspaceId)) {
      event.preventDefault();
      event.stopPropagation();
      if (composerDisabled) return;
      const pasted = Array.from(items).flatMap((item) => {
        const file = item.kind === 'file' ? item.getAsFile() : null;
        return file === null ? [] : [file];
      });
      const problems = useHomeComposerStore.getState().addCloudFiles(pasted);
      setSendError(problems.length > 0 ? problems.join('\n') : null);
      return;
    }
    if (filesGuestGate.interceptAttachment()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const isCurrent = filesGuestGate.captureAccess();

    const filePaths: string[] = [];
    const blobFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (!file) continue;
        if ('path' in file && typeof file.path === 'string' && file.path) {
          filePaths.push(file.path);
        } else {
          blobFiles.push(file);
        }
      }
    }
    if (filePaths.length === 0 && blobFiles.length === 0) return;

    event.preventDefault();

    if (composerDisabled) return;
    const { workspaceId: draftWorkspaceId, branchTarget: draftBranchTarget } =
      useHomeComposerStore.getState();
    if (!draftWorkspaceId) return;

    const target = {
      projectId: draftWorkspaceId,
      worktreeId: resolveHomeAttachmentWorktreeId(
        isCoworkChatTarget(draftWorkspaceId),
        draftBranchTarget,
      ),
    };
    const importToken = useHomeComposerStore.getState().beginAttachmentImport();
    void (async (): Promise<void> => {
      try {
        const clipboardItems = await createClipboardAttachments(
          blobFiles,
          'clipboard-image',
        );
        if (!isCurrent()) return;
        const imported = await importChatAttachments(
          target,
          filePaths,
          clipboardItems,
          isCurrent,
        );
        const store = useHomeComposerStore.getState();
        if (!isCurrent()) return;
        if (
          !isHomeAttachmentImportCurrent(
            target,
            importToken.draftGeneration,
            store.workspaceId,
            store.branchTarget,
            store.workspaceId !== null && isCoworkChatTarget(store.workspaceId),
            store.draftGeneration,
          )
        ) {
          return;
        }
        store.addAttachments(imported, target);
        store.setSendError(null);
      } catch (error) {
        const appError = toAppError(resolveClientAppError(error));
        const store = useHomeComposerStore.getState();
        if (!appError || !isCurrent()) return;
        if (
          isHomeAttachmentImportCurrent(
            target,
            importToken.draftGeneration,
            store.workspaceId,
            store.branchTarget,
            store.workspaceId !== null && isCoworkChatTarget(store.workspaceId),
            store.draftGeneration,
          )
        ) {
          store.setSendError(
            inlineFailure(appError, 'Couldn’t add the attachments.'),
          );
        }
      } finally {
        useHomeComposerStore.getState().finishAttachmentImport(importToken);
      }
    })();
  }

  function handleEditorKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (composerMenu.handleKeyDown(e)) return;
    if (e.key !== 'Enter' || e.shiftKey || e.metaKey) return;

    const {
      mode: draftMode,
      workspaceId: draftWorkspaceId,
      text: draftText,
      attachments: draftAttachments,
      pendingAttachmentImportIds,
      isSending,
    } = useHomeComposerStore.getState();
    if (homeBot.selected) {
      if (isSending || draftText.trim().length === 0) return;
      e.preventDefault();
      void handleSend();
      return;
    }
    if (
      composerDisabled ||
      isSending ||
      pendingAttachmentImportIds.length > 0 ||
      !draftWorkspaceId ||
      !isHomeSendEnabled(draftMode, draftText, draftAttachments)
    ) {
      return;
    }

    e.preventDefault();
    void handleSend();
  }

  function clearComposerAfterSend(prevWorkspaceId: string): void {
    const { workspaceId, text, fileReferences } =
      useHomeComposerStore.getState();
    if (text === '' && fileReferences.length === 0) {
      homeComposerDraftContextKey = null;
    }
    if (workspaceId !== null) return;
    resetEditor(editor);
    setEditorValue(createEmptyValue());
    setDraft({ text: '', fileReferences: [] });
    homeComposerDraftContextKey = null;
    selectWorkspace(prevWorkspaceId, { keepBotTarget: true });
  }

  function detachIfStillAttached(attached: TaskReadyPipelineInsertion): void {
    if (useHomeComposerStore.getState().selectedWorkflow === attached)
      useHomeComposerStore.getState().detachWorkflow();
  }

  function openAttachWorkflow(): void {
    const {
      workspaceId: draftWorkspaceId,
      branchTarget,
      branchTargets,
      newWorktreeBaseTarget: base,
      selectedWorkflow,
    } = useHomeComposerStore.getState();
    if (!draftWorkspaceId || isHomeCloudTarget(draftWorkspaceId)) return;
    const target = resolveTaskReadyLaunchTarget(
      projects.find((p) => p.id === draftWorkspaceId),
      branchTarget,
      branchTargets?.branches ?? [],
      base,
    );
    attachOpenedForRef.current = `${homeLaunchTargetKey(
      useHomeComposerStore.getState(),
    )}#${useWorkspaceContextStore.getState().accountEpoch}`;
    void pipelineLauncher.open(draftWorkspaceId, '', target, {
      purpose: 'attach',
      ...(selectedWorkflow === null
        ? {}
        : {
            initialPipeline: {
              id: selectedWorkflow.id,
              source: selectedWorkflow.source,
            },
            review: selectedWorkflow,
          }),
    });
  }

  function handleSend(
    origin: 'user' | 'github-connect-resume' = 'user',
  ): HomeSendAttempt {
    if (homeBot.selected)
      return origin === 'user' ? sendHomeDraftToBot() : null;
    const sendAccountEpoch = useWorkspaceContextStore.getState().accountEpoch;
    const {
      mode,
      planMode: submittedPlanMode,
      workspaceId: draftWorkspaceId,
      text,
      attachments,
      branchTarget,
      branchTargets,
      branchTargetsStatus,
      newWorktreeBaseTarget: base,
      scheduledSendDraft: submittedSchedule,
      pendingAttachmentImportIds,
    } = useHomeComposerStore.getState();
    const submittedStore = useHomeComposerStore.getState();
    const submittedProvider = resolveHomeEffectiveProviderType(
      draftWorkspaceId,
      submittedStore.model,
      submittedStore.executionHarness,
    );
    if (!draftWorkspaceId) return null;
    if (pendingAttachmentImportIds.length > 0) return null;
    if (origin === 'user' && billingSendGuardRef.current?.() === true)
      return null;
    const currentScope = getHomeScope();
    if (
      resolveHomeTargetReadiness({
        workspaceId: draftWorkspaceId,
        fallbackWorkspaceId: currentScope.fallbackWorkspaceId,
        personalDefaultRegistered: isPersonalDefaultChatsRegistered(),
        defaultChats: defaultChats.state,
        targetUsable: isHomeSendTargetUsable(draftWorkspaceId),
        hydrated: useProjectsStore.getState().hasHydratedProjects,
        contextReady:
          !orgProjectsEnabled || useWorkspaceContextStore.getState().hydrated,
      }) !== 'ready'
    ) {
      return null;
    }

    if (mode === 'pipeline' && !isHomeCloudTarget(draftWorkspaceId)) {
      const taskText = buildPipelineTaskText(text, attachments);
      const workspace = projects.find((p) => p.id === draftWorkspaceId);
      if (
        branchTarget.kind === 'new-worktree' &&
        homeWorktreeBaseMissing(base, branchTargets, branchTargetsStatus)
      ) {
        setSendError(MISSING_HOME_WORKTREE_BASE_MESSAGE);
        return null;
      }
      const target = resolveTaskReadyLaunchTarget(
        workspace,
        branchTarget,
        branchTargets?.branches ?? [],
        base,
      );
      const attached = useHomeComposerStore.getState().selectedWorkflow;
      if (attached === null) {
        void pipelineLauncher.open(draftWorkspaceId, taskText, target);
        return null;
      }
      if (pipelineLauncher.running) return null;
      return pipelineLauncher
        .launch(
          draftWorkspaceId,
          taskText,
          target,
          attached,
          attached.targetKey !==
            homeLaunchTargetKey(useHomeComposerStore.getState()),
        )
        .then((outcome) => {
          if (outcome === 'dispatched') detachIfStillAttached(attached);
          return outcome === 'dispatched';
        });
    }

    const submittedTask = snapshotHomeTask(variant);
    const submittedWorkspace = useProjectsStore
      .getState()
      .projects.find((project) => project.id === draftWorkspaceId);
    if (origin === 'user') trackHomeChatSend();
    return (async (): Promise<boolean> => {
      const sent = await dispatchHomeSend();
      if (
        sent &&
        useWorkspaceContextStore.getState().accountEpoch === sendAccountEpoch
      ) {
        clearComposerAfterSend(draftWorkspaceId);
        if (
          isGenuinePlanModeUse({
            planMode: submittedPlanMode,
            planAvailable: !isCoworkChatTarget(draftWorkspaceId),
            planReadOnly: isPlanModeReadOnly(submittedProvider),
            pipelineMode: false,
          })
        )
          void getPlanModeHintStore().getState().markTried();
        const acceptedTurn =
          submittedSchedule === null &&
          (text.trim().length > 0 || attachments.length > 0);
        if (acceptedTurn)
          void getGitHubStarPromptStore()?.getState().noteTurnSent();
        notifyHomeTaskSent({
          kind: 'chat',
          acceptedTurn,
          worktreeChat:
            submittedWorkspace !== undefined &&
            submittedWorkspace.type !== 'cowork',
        });
        void maybeOfferRepeatTaskAutomation(submittedTask);
      }
      return sent;
    })();
  }

  const pendingGitHubConnectResume = useHomeComposerStore(
    (s) => s.pendingGitHubConnectResume,
  );
  useEffect(() => {
    if (!pendingGitHubConnectResume) return;
    const store = useHomeComposerStore.getState();
    const pending = store.pendingGitHubConnectResume;
    if (!pending) return;
    if (!isGitHubConnectResumeFresh(pending)) {
      store.consumeGitHubConnectResume();
      return;
    }
    void handleSend('github-connect-resume');
    useHomeComposerStore.getState().consumeGitHubConnectResume();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingGitHubConnectResume]);

  const childRepos = useMemo(() => {
    const project = projects.find((p) => p.id === workspaceId);
    if (!project || project.type !== 'multi-repo') return [];
    return project.repos.map((repo) => ({ id: repo.id, name: repo.name }));
  }, [projects, workspaceId]);
  const linkProjectPreview = useHomeLinkProjectPreview();
  const seedFallbackNotice = useHomeSeedFallback(
    targetUsable && linkProjectPreview === null,
  );
  useHomeSeedFallbackRecovery();
  const showWorkspacePicker =
    shouldShowHomeWorkspacePicker(
      homeScope,
      workspaceId,
      seedFallbackNotice !== null,
    ) ||
    linkProjectPreview !== null ||
    homeBot.target !== null;
  const selectionPickersVisible =
    linkProjectPreview === null && !homeBot.selected;
  const showComposerContext =
    showWorkspacePicker ||
    (selectionPickersVisible &&
      (showBranchPicker || showNewWorktreeBasePicker || childRepos.length > 0));

  const heading = useHomeHeading();
  const homeComposerRef = useRef<HTMLDivElement>(null);
  const billingGateProjectId = workspaceId ?? homeScope.fallbackWorkspaceId;
  const canRetryDefault = useChatStore(
    (state) =>
      mode === 'chat' &&
      model === undefined &&
      billingGateProjectId !== null &&
      canDiscoverAntigravityDefault(billingGateProjectId, state.modelDefaults),
  );
  const billingGateShown =
    useDesktopBillingGate().gate.shown &&
    !isHomeCloudTarget(workspaceId) &&
    !canRetryDefault;
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [planModeHint, setPlanModeHint] = useState<PlanModeSuggestion | null>(
    null,
  );

  return (
    <Surface
      data-testid="home-surface"
      data-variant={variant}
      data-workspace-selected={homeWorkspaceSelectedState(workspaceId)}
      data-target-kind={homeTargetKind}
      variant="pane"
      padding="roomy"
      extent="parent"
      data-page-scroll-gutter=""
      className="relative flex w-full flex-col items-center justify-center overflow-auto"
    >
      <ComposerHeroFrame
        anchorTestId="home-composer-anchor"
        groupTestId="home-composer-group"
        shellTestId="home-composer-shell"
        rhythm="spacious"
        above={
          <div className={homeHeadingComposerGap()}>
            <Heading
              level={1}
              variant="display"
              data-testid="home-heading"
              className="min-w-0 text-center"
            >
              {heading}
            </Heading>
          </div>
        }
        aboveNotices={[
          targetReadiness === 'unavailable' && !homeBot.selected ? (
            <Notice
              key="home-default-chats"
              data-testid="home-default-chats-unavailable"
              intent="attention"
              title="Couldn’t prepare this chat"
              className="pointer-events-auto"
              actions={
                <NoticeButton
                  variant="primary"
                  data-testid="home-default-chats-retry"
                  onClick={retrySendTarget}
                >
                  Try again
                </NoticeButton>
              }
            >
              {remoteUnavailable?.includesCommand ? (
                <span className={REPLAY_BLOCK_CLASS}>
                  {homeUnavailableChatMessage(remoteNotices)}
                </span>
              ) : (
                homeUnavailableChatMessage(
                  remoteMode && remoteSnapshotFailed ? remoteNotices : null,
                )
              )}
            </Notice>
          ) : null,
          seedFallbackNotice ? (
            <HomeUnavailableProjectNotice
              key="home-project-unavailable"
              notice={seedFallbackNotice}
              onChangeProject={() =>
                setWorkspaceCommandOpenSignal((signal) => signal + 1)
              }
            />
          ) : null,
          showsRestoreNotices ? (
            <HomeRestoreNotices key="home-restore" />
          ) : null,
          homeVoiceMode?.failure ? (
            <div key="voice-mode-failure" className="pointer-events-auto">
              <ComposerVoiceModeFailure voiceMode={homeVoiceMode} />
            </div>
          ) : null,
          unbillableModelSwitch ? (
            <ModelUnavailableNotice
              key="model-unavailable"
              testId="home-composer-model-unavailable"
              modelLabel={unbillableModelSwitch.modelLabel}
              reason={unbillableModelSwitch.reason}
              onChooseModel={() => requestModelPickerOpen({ scope: 'home' })}
            />
          ) : modelReplacement ? (
            <NewChatModelReplacedNotice
              key="model-replaced"
              replacement={modelReplacement}
              onChooseModel={() => requestModelPickerOpen({ scope: 'home' })}
              testId="home-composer-model-replaced"
              className="pointer-events-auto"
            />
          ) : null,
          missingFolderRecovery ? (
            <Notice
              errorSource="home-composer-missing-folder"
              displayErrorCode="external.state_changed"
              key="send-error"
              data-testid="home-composer-error"
              intent="destructive"
              title="Couldn’t send"
              className="pointer-events-auto"
              onDismiss={(): void => setSendError(null)}
              dismissLabel="Dismiss"
              announceDetail
              {...(locateFolderStatus === 'failed'
                ? { detail: 'Couldn’t open the folder location.' }
                : {})}
              actions={
                <>
                  <NoticeButton
                    variant="secondary"
                    data-testid="home-composer-error-choose-project"
                    onClick={(): void => {
                      requestWorkspacePickerOpen();
                    }}
                  >
                    Choose another project
                  </NoticeButton>
                  {canLocateFolder && (
                    <NoticeButton
                      variant="primary"
                      data-testid="home-composer-error-locate-folder"
                      busy={locateFolderStatus === 'opening'}
                      busyLabel="Opening…"
                      onClick={locateMissingFolder}
                    >
                      Locate folder
                    </NoticeButton>
                  )}
                </>
              }
            >
              {inlineFailureText(missingFolderRecovery.failure)}
            </Notice>
          ) : sendError &&
            sendErrorChooseModel?.message === inlineFailureText(sendError) ? (
            <FirstSendFailedNotice
              key="send-error"
              data-testid="home-composer-error"
              title={FIRST_SEND_FAILED_TITLE}
              message={inlineFailureText(sendError) ?? ''}
              onChooseModel={() => requestModelPickerOpen({ scope: 'home' })}
              focusKey={
                surfaceVisible && sendErrorChooseModel.focus
                  ? sendErrorChooseModel.failureId
                  : null
              }
              onDismiss={(): void => setSendError(null)}
              className="pointer-events-auto"
            />
          ) : sendError ? (
            <HomeSendErrorBanner
              key="send-error"
              onRetry={
                billingGateShown
                  ? null
                  : (): void => {
                      void handleSend();
                    }
              }
            />
          ) : null,
        ]}
        aboveContext={
          !billingGateShown &&
          (showComposerContext || planModeHint?.visible === true) && (
            <ComposerDrawer
              edge="top"
              data-testid="home-composer-context-overhang"
              className="pointer-events-auto z-10"
            >
              {planModeHint !== null ? (
                <PlanModeHint hint={planModeHint} />
              ) : null}
              <HomeComposerContextRow visible={showComposerContext}>
                {showWorkspacePicker && (
                  <HomeWorkspacePicker
                    commandOpenSignal={workspaceCommandOpenSignal}
                    shortcutEnabled={variant === 'page'}
                    onRestoreFocus={(): void => focusEditor(editor)}
                    seedFallbackActive={seedFallbackNotice !== null}
                  />
                )}
                {selectionPickersVisible && showBranchPicker && (
                  <HomeBranchPicker />
                )}
                {selectionPickersVisible && canRevealBranchPicker && (
                  <Tooltip
                    whenClipped
                    label={collapsedBranchSummary}
                    clamp
                    replayBlock
                    disabled={!collapsedBranchSummary}
                    className="min-w-0 max-w-full"
                    allowShrink
                  >
                    <Button
                      variant="secondary"
                      size="compact"
                      className="max-w-52"
                      data-testid="home-branch-picker-see-more"
                      aria-label={`${collapsedBranchSummary}. Choose a worktree or branch`}
                      onClick={(): void =>
                        useHomeComposerStore
                          .getState()
                          .setBranchPickerRevealed(true)
                      }
                    >
                      <span className="truncate">{collapsedBranchSummary}</span>

                      <ChevronDownMediumIcon size="sm" className="shrink-0" />
                    </Button>
                  </Tooltip>
                )}
                {selectionPickersVisible && showNewWorktreeBasePicker && (
                  <HomeBaseBranchPicker />
                )}
                {selectionPickersVisible && childRepos.length > 0 && (
                  <div data-testid="home-directory-picker">
                    <DirectoryPicker
                      currentRepoId={selectedRepoId}
                      childRepos={childRepos}
                      disabled={composerDisabled}
                      onSelect={setSelectedRepoId}
                    />
                  </div>
                )}
              </HomeComposerContextRow>
            </ComposerDrawer>
          )
        }
        composer={
          billingGateShown ? (
            <DesktopBillingSetupGate
              surface="home"
              {...(billingGateProjectId !== null
                ? { projectId: billingGateProjectId }
                : {})}
              composerRef={homeComposerRef}
              onReturnFocus={(): void => focusEditor(editor)}
            />
          ) : (
            <div>
              <ChatComposerShell
                shellRef={homeComposerRef}
                dataTestId="home-composer"
                className="z-20 w-full"
              >
                <ModelGatewayKeyBanner
                  selectedGatewayOrganizationId={selectedGatewayOrganizationId}
                  selectedAiGatewayId={selectedAiGatewayId}
                />
                <span
                  ref={composerMenu.anchorRef}
                  aria-hidden
                  className="pointer-events-none absolute inset-0"
                />
                <DraftComposerEditor
                  editor={editor}
                  typeToFocus
                  value={editorValue}
                  onChange={handleEditorChange}
                  onKeyDown={handleEditorKeyDown}
                  onPaste={handleEditorPaste}
                  placeholder={
                    voiceRecording
                      ? 'Start talking…'
                      : mode === 'pipeline'
                        ? 'Describe the task we are working on'
                        : defaultChatPlaceholder(true, true)
                  }
                  dataTestId="home-composer-editor"
                />

                {mode === 'chat' && scheduledSendDraft && (
                  <div className="px-4 pt-2">
                    <Chip
                      icon={ScheduleIcon}
                      onRemove={() => setScheduledSendDraft(null)}
                      removeLabel="Clear scheduled send"
                      data-testid="home-scheduled-send-pill"
                      removeTestId="home-scheduled-send-pill-clear"
                    >
                      Scheduled send{' '}
                      {new Date(scheduledSendDraft.runAt).toLocaleString()}
                    </Chip>
                  </div>
                )}

                <HomeComposerControls
                  onAttachWorkflow={openAttachWorkflow}
                  key={`${accountEpoch}:${homeComposerContextKey(scopingContext)}`}
                  composerActionScope={composerActionScope}
                  composerMenu={composerMenu}
                  searchFiles={searchComposerFiles}
                  onSelectFile={(file) =>
                    composerMenu.insertFile(file, (fileIndex ?? []).length)
                  }
                  editor={editor}
                  hintDraftRevision={hintDraftRevision}
                  disabled={composerDisabled}
                  targetPending={
                    !homeBot.selected && targetReadiness === 'pending'
                  }
                  botTarget={homeBot.selected}
                  shortcutEnabled={variant === 'page'}
                  onSend={() => {
                    void handleSend();
                  }}
                  sendSpokenTurn={() => handleSend()}
                  billingSendGuardRef={billingSendGuardRef}
                  onEditorExternallyChanged={handleEditorExternallyChanged}
                  commands={homeBot.selected ? [] : composerCommands}
                  commandsRefreshing={slashCommandsRefreshing}
                  isCodex={isCodexProvider}
                  onSelectCommand={handlePopupSelectCommand}
                  composerBoxRef={homeComposerRef}
                  onVoiceRecordingChange={setVoiceRecording}
                  onPlanModeHintChange={setPlanModeHint}
                  voiceDestinationKey={`${workspaceId ?? ''}/${draftGeneration}`}
                />
                {mode === 'pipeline' && taskPlanPreset && (
                  <div
                    data-testid="home-task-plan-guidance"
                    className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pb-3"
                  >
                    <Surface
                      variant="subtle"
                      corner="8"
                      className="shrink-0 inline-block"
                    >
                      <div className="inline-flex items-center gap-1 py-0.5 pl-2.5 pr-0.5 text-xs font-medium fg-secondary">
                        <span>Task planning</span>
                        <Tooltip label="Cancel task planning">
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            data-testid="home-task-plan-cancel"
                            aria-label="Cancel task planning"
                            disabled={composerDisabled}
                            onClick={(): void => {
                              useHomeComposerStore.getState().setMode('chat');
                              focusEditor(editor);
                            }}
                          >
                            <CloseMediumIcon size={16} aria-hidden="true" />
                          </Button>
                        </Tooltip>
                      </div>
                    </Surface>
                    <p
                      role="status"
                      className="min-w-0 flex-1 basis-64 text-xs fg-secondary"
                    >
                      <span className="sr-only">Task planning selected. </span>
                      Describe your task above, then submit to generate a plan.
                    </p>
                  </div>
                )}
              </ChatComposerShell>
            </div>
          )
        }
        hanging={
          <>
            {linkTargetVisible && !billingGateShown && !homeBot.selected && (
              <div
                data-testid="home-link-target-slot"
                className="flex justify-center px-4 pt-4"
              >
                <HomeLinkTarget
                  onChooseProject={(): void =>
                    setWorkspaceCommandOpenSignal((signal) => signal + 1)
                  }
                />
              </div>
            )}
            {!cloudTarget && !homeBot.selected && (
              <HomeIssueProjectSuggestion />
            )}
            <div data-testid="home-mcp-sign-in">
              {mode === 'chat' && !cloudTarget && !homeBot.selected && (
                <HomeMcpSignInStrip
                  selections={pluginSelections}
                  ownerKey={`${workspaceId ?? ''}/${draftGeneration}/${mode}`}
                  getSelections={(): ChatTabPluginSelections | null => {
                    const current = useHomeComposerStore.getState();
                    return current.workspaceId === workspaceId &&
                      current.draftGeneration === draftGeneration &&
                      current.mode === mode
                      ? current.pluginSelections
                      : null;
                  }}
                  onSelectionsChange={(next): boolean => {
                    const current = useHomeComposerStore.getState();
                    if (
                      current.workspaceId !== workspaceId ||
                      current.draftGeneration !== draftGeneration ||
                      current.mode !== mode
                    )
                      return false;
                    current.setPluginSelections(next);
                    return (
                      useHomeComposerStore.getState().pluginSelections === next
                    );
                  }}
                  reportUiState={variant === 'page'}
                />
              )}
            </div>
          </>
        }
        below={
          <>
            {belowComposerGallery ? (
              <HomeBelowComposerGallery />
            ) : (
              <>
                <HomeContinueSection
                  onVisibilityChange={setContinueVisible}
                  interruptedActive={variant === 'page' && surfaceVisible}
                  isPageVariant={variant === 'page'}
                />

                {variant === 'page' &&
                  !billingGateShown &&
                  !homeBot.selected &&
                  selectedWorkspace &&
                  selectedWorkspace.type !== 'cowork' && (
                    <HomeWorkspaceReadiness
                      key={selectedWorkspace.id}
                      workspaceId={selectedWorkspace.id}
                      workspaceName={selectedWorkspace.name}
                    />
                  )}

                {suggestedPrompts.length > 0 && !billingGateShown && (
                  <SuggestedPromptChips
                    prompts={suggestedPrompts}
                    surface="home"
                    onSelect={handleSelectSuggestedPrompt}
                  />
                )}
              </>
            )}
          </>
        }
      />
      {pipelineLauncher.ctx && (
        <TaskReadyPipelineModal
          {...(attachingWorkflow
            ? {
                attach: {
                  onCreateWorkflow: (): void => {
                    pipelineLauncher.close();
                    openNewWorkflowDraft();
                  },
                },
              }
            : {})}
          cwd={pipelineLauncher.ctx.cwd}
          repoChoices={pipelineLauncher.ctx.repoChoices}
          executionScope={pipelineLauncher.ctx.executionScope}
          initialPipelineId={
            modalPreset?.pipelineId ?? pipelineLauncher.ctx.initialPipeline?.id
          }
          {...(modalPreset === null &&
          pipelineLauncher.ctx.initialPipeline !== undefined
            ? {
                initialPipelineSource:
                  pipelineLauncher.ctx.initialPipeline.source,
              }
            : {})}
          initialInputs={
            modalPreset?.inputs ?? pipelineLauncher.ctx.review?.inputs
          }
          {...(pipelineLauncher.ctx.review
            ? {
                review: {
                  selectedRepoId: pipelineLauncher.ctx.review.selectedRepoId,
                  settings: reviewRunSettings(pipelineLauncher.ctx.review),
                },
              }
            : {})}
          onClose={(): void => {
            useHomeComposerStore.getState().stageTaskPlanPreset(null);
            pipelineLauncher.close();
          }}
          onRun={async (...args): Promise<void> => {
            if (attachingWorkflow) {
              if (attachOpenedForRef.current !== liveAttachScope) {
                pipelineLauncher.close();
                return;
              }
              const [
                pipelineId,
                pipeline,
                inputs,
                selectedRepoId,
                pluginCollectionContext,
              ] = args;
              useHomeComposerStore.getState().attachWorkflow({
                targetKey: homeLaunchTargetKey(useHomeComposerStore.getState()),
                id: pipelineId,
                source: pipeline.info.source,
                name: pipeline.info.name,
                pipeline,
                inputs,
                selectedRepoId,
                pluginCollectionContext,
                watcherSelection: pipelineLauncher.watcherSelection,
              });
              pipelineLauncher.close();
              return;
            }
            const reviewed = pipelineLauncher.ctx?.review;
            const dispatched = await pipelineLauncher.run(...args);
            if (dispatched && reviewed !== undefined)
              detachIfStillAttached(reviewed);
            if (dispatched) {
              useHomeComposerStore.getState().stageTaskPlanPreset(null);
            }
          }}
          isRunning={pipelineLauncher.running}
          runError={pipelineLauncher.runError}
          watcherRecipientGroups={taskWatcherGroups}
          onWatcherSelectionChange={pipelineLauncher.setWatcherSelection}
        />
      )}
    </Surface>
  );
}
