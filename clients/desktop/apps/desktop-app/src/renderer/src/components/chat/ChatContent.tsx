import { LiveShareCommentActionsContext } from '@/live-share/live-share-comments';
import { BotEmptyStateContext } from './botEmptyStateContext';
import { TranscriptFooterContext } from './transcriptFooterContext';
import { LiveSharePeopleContext } from '@canopy/ui-app/sharing';
import { publishLiveShareRoom } from '@/live-share/live-share-room-context';
import { useOwnerLiveShareComments } from '@/live-share/useOwnerLiveShareComments';
import {
  Surface,
  ChatEmptyState,
  ComposerNoticeScope,
  ComposerNoticeStack,
  ComposerTrayProvider,
  TranscriptPagingControls,
  ErrorBanner,
  useComposerNoticeSlot,
} from '@canopy/ui-shared/components';
import { estimateTranscriptWindowBytes } from '@canopy/agent-transcript/transcript-storage';
import {
  loadChatTranscriptPage,
  needsNewestTranscriptPage,
  TRANSCRIPT_PAGE_LOAD_ERROR,
} from '@/stores/chat/transcript-pages';
import { useChatTranscriptResidency } from '@/stores/chat/transcript-residency-host';
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  ChatAttachmentPromptContext,
  FileReference,
} from '@canopy/desktop-shared/types';
import {
  useChatStore,
  type ChatMessage,
  type QueuedChatMessage,
} from '@/stores/chatStore';
import { canRetryChatAntigravityDefault } from '@/stores/chat/context';
import { hasPendingApprovalForChat } from '@/stores/chat/pending-approvals';
import { useShallow } from 'zustand/react/shallow';
import { QueuedEditComposerSlot } from '@canopy/ui-app/chat-panel';
import { ChatInput } from './ChatInput';
import { DesktopBotHeldTaskNotice } from '@/components/bots/DesktopBotHeldTaskNotice';
import { DesktopBotSignInNotices } from '@/components/bots/DesktopBotSignInNotices';
import { WorkflowUploadApprovals } from '@/components/bots/WorkflowUploadApprovals';
import { BotHeldTaskQueuedMessage, useBotHeldTask } from '@canopy/ui-app/bots';
import { DesktopBillingSetupGate } from '@/components/billing/DesktopBillingSetupGate';
import { useDesktopBillingGate } from '@/hooks/useDesktopBillingReadiness';
import { isWebCoreScope } from '@/lib/chat-authority';
import { ChatStateNotices } from './ChatStateNotices';
import { ComposerWorkDrawerProvider } from './composer-work-drawer-context';
import { StaleTranscriptCatchUpControls } from './StaleTranscriptCatchUpControls';
import { useClearNewestPageError } from './useClearNewestPageError';
import { LoadingSpinner } from '../shared/loading/spinners/LoadingSpinner';
import { useTranscriptSearch } from '@/hooks/useTranscriptSearch';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import { useContentSearch } from '@/hooks/useContentSearch';
import { LegacyTranscriptSearchContext } from './transcript-search-reveal';
import { createDomSearchExecutor } from '@/lib/dom-search-highlight';
import { getSavedChatScrollPosition } from '@/lib/tab-scroll-positions';
import {
  useSurfaceFindStore,
  type FindController,
} from '@/stores/surfaceFindStore';
import { usePanelHostState } from '@/lib/panels/panel-host-context';
import type { SearchExecutor } from '@/components/shared/search/search-types';
import type { ActiveComposerView, ActiveTranscriptView } from './types';
import type { ScheduledQueuedMessage } from '@/lib/worktreeSessionPromptAutomations';
import { useUserMessageHistory } from './useUserMessageHistory';
import { useQueuedMessageComposerEditor } from './useQueuedMessageComposerEditor';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import type { ChatInterfaceModeControl } from './chatInterfaceModes';
import {
  loadChatMessageListModule,
  loadedChatMessageListModule,
} from './chatMessageListChunk';

const LazyChatMessageList = lazy(() =>
  loadChatMessageListModule().then((m) => ({ default: m.ChatMessageList })),
);

interface ChatContentProps {
  transcript: ActiveTranscriptView | null;
  composerTab: ActiveComposerView | null;
  onClearQueuedMessage?: (index: number) => void;
  onForceQueuedMessage?: (index: number) => void;
  onEditQueuedMessage?: (index: number, message?: QueuedChatMessage) => void;
  onCancelEditQueuedMessage?: () => void;
  onSaveEditQueuedMessage?: (
    index: number,
    text: string,
    fileReferences: FileReference[],
    attachmentPaths: string[],
    attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
    inputMode: 'typed' | 'voice',
    scheduledSendDraft: { runAt: string } | undefined,
    expected?: QueuedChatMessage,
    localAccountEpoch?: number,
  ) => void;
  onResetToPoint?: (userMessageId: string) => Promise<void>;
  beforeComposer?: ReactNode;
  interfaceModeControl?: ChatInterfaceModeControl;
  extraFileReferences?: FileReference[];
  targetOverride?: { projectId: string; worktreeId: string; chatId: string };
  nativeSessionComposer?: boolean;
  allowCursor?: boolean;
  hideBranchActions?: boolean;
  hidePlanMode?: boolean;
  hideDirectoryPicker?: boolean;
  disableTerminalMode?: boolean;
  disableFileTypeahead?: boolean;
  lockedSkillRefs?: { sourceId: string; skillName: string }[];
  offerNewChatRemoval?: boolean;
  onSendMessage?: (
    text: string,
    fileReferences?: FileReference[],
    inputMode?: 'typed' | 'voice',
    attachmentPaths?: string[],
    attachmentPromptContexts?: ChatAttachmentPromptContext[],
  ) => Promise<void>;
  scheduledMessages?: ScheduledQueuedMessage[];
  onEditScheduledMessage?: (automationId: string) => void;
  onCancelEditScheduledMessage?: () => void;
  onSaveEditScheduledMessage?: (
    automationId: string,
    text: string,
    fileReferences: FileReference[],
    attachmentPaths: string[],
    attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
    inputMode: 'typed' | 'voice',
    scheduledSendDraft: { runAt: string } | undefined,
    expected?: QueuedChatMessage,
    localAccountEpoch?: number,
  ) => void;
  onClearScheduledMessage?: (automationId: string) => void;
  onSendScheduledMessageNow?: (automationId: string) => void;
  editingScheduledMessageId?: string | null;
  runningScheduledMessageIds?: ReadonlySet<string>;
  scheduledMessageError?: string | null;
  queuedMessageSchedulingEnabled?: boolean;
  hideComposer?: boolean;
  emptyStateSuggestions?: ReactNode;
  emptyStateCenter?: ReactNode;
  emptyStateCenterPlacement?: 'bottom' | 'center';
  searchShortcutActive?: boolean;
  findSurfaceVisible?: boolean;
}

function BillingGateNoticeSlot(): null {
  useComposerNoticeSlot('billing-setup-gate');
  return null;
}

function FallbackChatStateNotices({
  projectId,
  worktreeId,
  chatId,
}: {
  projectId: string;
  worktreeId: string;
  chatId: string | undefined;
}): JSX.Element {
  return (
    <div className="mx-auto w-full max-w-[var(--chat-composer-shell-width)] chat-width-transition shrink-0 px-4">
      <ComposerNoticeStack data-testid="chat-content-state-notices">
        <ChatStateNotices
          projectId={projectId}
          worktreeId={worktreeId}
          {...(chatId !== undefined ? { chatId } : {})}
        />
      </ComposerNoticeStack>
    </div>
  );
}

const NO_MESSAGES: ChatMessage[] = [];

export function ChatContent({
  transcript,
  composerTab,
  onClearQueuedMessage,
  onForceQueuedMessage,
  onEditQueuedMessage,
  onCancelEditQueuedMessage,
  onSaveEditQueuedMessage,
  onResetToPoint,
  beforeComposer,
  interfaceModeControl,
  extraFileReferences,
  targetOverride,
  nativeSessionComposer,
  allowCursor,
  hideBranchActions: hideBranchActionsProp,
  hidePlanMode,
  hideDirectoryPicker,
  disableTerminalMode,
  disableFileTypeahead,
  lockedSkillRefs,
  offerNewChatRemoval,
  onSendMessage,
  scheduledMessages = [],
  onEditScheduledMessage,
  onCancelEditScheduledMessage,
  onSaveEditScheduledMessage,
  onClearScheduledMessage,
  onSendScheduledMessageNow,
  editingScheduledMessageId = null,
  runningScheduledMessageIds,
  scheduledMessageError = null,
  queuedMessageSchedulingEnabled = false,
  hideComposer: hideComposerProp = false,
  emptyStateSuggestions,
  emptyStateCenter,
  emptyStateCenterPlacement = 'bottom',
  searchShortcutActive = true,
  findSurfaceVisible = searchShortcutActive,
}: ChatContentProps): JSX.Element {
  const readOnly = useWorkspaceIsReadOnly();
  const hideComposer = hideComposerProp || readOnly;
  const hideBranchActions = hideBranchActionsProp === true || readOnly;
  const searchHostRef = useRef<HTMLDivElement>(null);
  const messageContainerRef = useRef<HTMLDivElement>(null);
  const cancelShortcutFallbackRootRef = useRef<HTMLDivElement>(null);
  const billingGateShown = useDesktopBillingGate().gate.shown;
  const canRetryDefault = useChatStore((s) =>
    canRetryChatAntigravityDefault(s, targetOverride),
  );
  const searchExecutor = useMemo(
    (): SearchExecutor =>
      createDomSearchExecutor(() => messageContainerRef.current),
    [],
  );
  const searchExecutorRef = useRef<SearchExecutor>(searchExecutor);
  searchExecutorRef.current = searchExecutor;
  const domSearch = useContentSearch(searchExecutorRef);
  const queuedMessageEditor = useQueuedMessageComposerEditor({
    queuedMessages: transcript?.queuedMessages,
    editingQueuedMessageIndex: transcript?.editingQueuedMessageIndex,
    autoFocus: transcript?.editingQueuedMessageFocusAllowed,
    onCancelEditQueuedMessage,
    onSaveEditQueuedMessage,
    scheduledMessages,
    editingScheduledMessageId,
    onCancelEditScheduledMessage,
    onSaveEditScheduledMessage,
    composerTab,
    scheduleEnabled: queuedMessageSchedulingEnabled,
  });
  const userMessageHistory = useUserMessageHistory(
    hideComposer ? null : transcript,
  );
  const recoveryScope = useChatStore(
    useShallow((s) => {
      const target = targetOverride ?? s.selectedWorktree;
      return target
        ? { projectId: target.projectId, worktreeId: target.worktreeId }
        : null;
    }),
  );

  const heldTask = useBotHeldTask(
    readOnly || recoveryScope === null
      ? null
      : {
          projectId: recoveryScope.projectId,
          taskId: recoveryScope.worktreeId,
        },
  );

  const liveShareComments = useOwnerLiveShareComments(
    readOnly ? null : recoveryScope,
    transcript?.id,
    transcript?.messages ?? NO_MESSAGES,
    transcript?.transcriptWindow?.before !== undefined,
  );

  const liveShareRoom = liveShareComments.room;
  useEffect(
    () =>
      liveShareRoom === null ? undefined : publishLiveShareRoom(liveShareRoom),
    [liveShareRoom],
  );

  const approvalChatId = targetOverride?.chatId ?? transcript?.id;
  const noticeScopeKey = composerTab?.id ?? approvalChatId ?? 'chat-content';
  const waitingForApproval = useChatStore(
    (s): boolean =>
      recoveryScope !== null &&
      approvalChatId !== undefined &&
      hasPendingApprovalForChat(
        s.pendingApprovals,
        recoveryScope.projectId,
        recoveryScope.worktreeId,
        approvalChatId,
      ),
  );

  const canonicalSearchEnabled = Boolean(
    transcript?.transcript && recoveryScope,
  );
  const transcriptSearch = useTranscriptSearch(
    canonicalSearchEnabled && recoveryScope && transcript
      ? { ...recoveryScope, chatId: transcript.id }
      : null,
    transcript?.transcript?.transcriptRevision,
    messageContainerRef,
  );
  const search = canonicalSearchEnabled ? transcriptSearch : domSearch;

  const transcriptFooter = useContext(TranscriptFooterContext);
  const botEmptyState = useContext(BotEmptyStateContext);
  const [ChatMessageList] = useState(
    () => loadedChatMessageListModule()?.ChatMessageList ?? LazyChatMessageList,
  );
  const [pageLoading, setPageLoading] = useState(false);
  const [turnPageId, setTurnPageId] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const pageRequest = useRef(0);
  const pageInFlight = useRef(false);
  const pageProjectId = recoveryScope?.projectId;
  const pageWorktreeId = recoveryScope?.worktreeId;
  const pageChatId = transcript?.id;
  const pageScrollTarget = useMemo(
    () =>
      pageProjectId && pageWorktreeId && pageChatId
        ? {
            projectId: pageProjectId,
            worktreeId: pageWorktreeId,
            chatId: pageChatId,
          }
        : undefined,
    [pageChatId, pageProjectId, pageWorktreeId],
  );
  useChatTranscriptResidency(pageScrollTarget ?? null);
  const loadPage = useCallback(
    async (older = false, turnId?: string): Promise<void> => {
      if (!pageProjectId || !pageWorktreeId || !pageChatId) return;
      if (pageInFlight.current) return;
      pageInFlight.current = true;
      const request = ++pageRequest.current;
      setTurnPageId(turnId ?? null);
      setPageLoading(true);
      setPageError(null);
      try {
        await loadChatTranscriptPage(
          {
            projectId: pageProjectId,
            worktreeId: pageWorktreeId,
            chatId: pageChatId,
          },
          older,
          turnId,
          {
            retainOlderWindow:
              pageScrollTarget === undefined ||
              getSavedChatScrollPosition(pageScrollTarget)?.atBottom === false,
          },
        );
      } catch {
        if (pageRequest.current === request)
          setPageError(TRANSCRIPT_PAGE_LOAD_ERROR);
      } finally {
        if (pageRequest.current === request) {
          pageInFlight.current = false;
          setPageLoading(false);
        }
      }
    },
    [pageProjectId, pageScrollTarget, pageWorktreeId, pageChatId],
  );
  const needsTurnPage = needsNewestTranscriptPage(
    transcript,
    pageProjectId === undefined ? undefined : { projectId: pageProjectId },
  );
  useClearNewestPageError(needsTurnPage, setPageError);
  useEffect(() => {
    setTurnPageId(null);
    if (!pageInFlight.current) setPageLoading(false);
    setPageError(null);
    return (): void => {
      pageRequest.current += 1;
      pageInFlight.current = false;
    };
  }, [loadPage]);
  useEffect(() => {
    if (needsTurnPage) void loadPage();
  }, [loadPage, needsTurnPage]);
  const loadTurn = useCallback(
    (id: string): Promise<void> => loadPage(true, id),
    [loadPage],
  );
  const pageControls = (
    <StaleTranscriptCatchUpControls
      target={
        recoveryScope && pageChatId
          ? { ...recoveryScope, chatId: pageChatId }
          : null
      }
    >
      <TranscriptPagingControls
        key={transcript?.transcriptWindow?.before ?? 'initial'}
        loading={pageLoading && turnPageId === null}
        suspended={pageLoading}
        error={turnPageId === null ? pageError : null}
        hasEarlier={transcript?.transcriptWindow?.before !== undefined}
        needsLoad={transcript?.transcriptLoaded === false}
        onReload={() => {
          void loadPage();
        }}
        onLoadEarlier={() => {
          void loadPage(!needsTurnPage);
        }}
      />
    </StaleTranscriptCatchUpControls>
  );

  const transcriptChatId = transcript?.id;
  const hasUnsavedQueuedEdit = useChatStore(
    (s) =>
      recoveryScope !== null &&
      transcriptChatId !== undefined &&
      s.unsavedQueuedEdits.some(
        (edit) =>
          edit.worktreeKey ===
            `${recoveryScope.projectId}/${recoveryScope.worktreeId}` &&
          edit.chatId === transcriptChatId,
      ),
  );
  const showsTranscript = !(
    !transcript ||
    (transcript.transcriptLoaded !== false &&
      transcript.messages.length === 0 &&
      transcript.queuedMessages.length === 0 &&
      !hasUnsavedQueuedEdit &&
      !scheduledMessageError &&
      !scheduledMessages.some(
        (scheduled) => scheduled.scheduleKind === 'one_time',
      ))
  );
  const transcriptId = transcript?.id ?? null;
  const searchOpen = useSurfaceFindStore(
    (s) =>
      transcriptId !== null &&
      s.open &&
      s.mode === 'chat' &&
      s.activeScope.chat === transcriptId,
  );
  const searchRef = useRef(search);
  searchRef.current = search;

  const hostVisible = usePanelHostState().visible !== false;
  const findSearchable =
    findSurfaceVisible &&
    hostVisible &&
    showsTranscript &&
    transcriptId !== null;
  const findTitle = composerTab?.title.trim() || 'Chat';
  const findTitleRef = useRef(findTitle);
  findTitleRef.current = findTitle;
  useEffect(() => {
    const anchor = searchHostRef.current;
    if (!findSearchable || transcriptId === null || !anchor) return undefined;
    const controller: FindController = {
      mode: 'chat',
      scopeKey: transcriptId,
      title: findTitleRef.current,
      anchor,
      setQuery: (query) => searchRef.current.setQuery(query),
      next: () => searchRef.current.goToNext(),
      previous: () => searchRef.current.goToPrevious(),
      close: () => searchRef.current.close(),
      retry: () => searchRef.current.refresh(),
    };
    useSurfaceFindStore.getState().registerController(controller);
    return (): void => {
      useSurfaceFindStore.getState().unregisterController(controller);
    };
  }, [findSearchable, transcriptId]);

  useEffect(() => {
    if (!findSearchable || transcriptId === null) return;
    useSurfaceFindStore
      .getState()
      .setControllerTitle('chat', transcriptId, findTitle);
  }, [findSearchable, findTitle, transcriptId]);

  const searchError = canonicalSearchEnabled ? transcriptSearch.error : null;
  useEffect(() => {
    if (!findSearchable || transcriptId === null) return;
    useSurfaceFindStore.getState().updateControllerState('chat', transcriptId, {
      currentIndex: search.currentIndex,
      totalCount: search.totalCount,
      error: searchError ?? null,
    });
  }, [
    findSearchable,
    transcriptId,
    search.currentIndex,
    search.totalCount,
    searchError,
  ]);

  const loadTurnFeedback = useChatStore((s) => s.loadTurnFeedback);
  const selectedProjectId = useChatStore((s) => s.selectedWorktree?.projectId);
  const selectedWorktreeId = useChatStore(
    (s) => s.selectedWorktree?.worktreeId,
  );
  const feedbackProjectId = targetOverride?.projectId ?? selectedProjectId;
  const feedbackWorktreeId = targetOverride?.worktreeId ?? selectedWorktreeId;
  const feedbackChatId = targetOverride?.chatId ?? transcript?.id;
  const { turnFeedback } = useScopeCapabilities({
    projectId: feedbackProjectId ?? '',
  });
  useEffect(() => {
    if (turnFeedback !== true) return;
    if (!feedbackProjectId || !feedbackWorktreeId || !feedbackChatId) return;
    void loadTurnFeedback({
      projectId: feedbackProjectId,
      worktreeId: feedbackWorktreeId,
      chatId: feedbackChatId,
    });
  }, [
    feedbackChatId,
    feedbackProjectId,
    feedbackWorktreeId,
    loadTurnFeedback,
    turnFeedback,
  ]);

  const wasSearchActiveRef = useRef(searchShortcutActive);
  useEffect(() => {
    const becameActive = searchShortcutActive && !wasSearchActiveRef.current;
    wasSearchActiveRef.current = searchShortcutActive;
    if (becameActive && searchOpen) {
      searchRef.current.refresh();
    }
  }, [searchShortcutActive, searchOpen]);

  if (!transcript || !showsTranscript) {
    const firstTurnUnderway =
      composerTab !== null &&
      (composerTab.status === 'streaming' ||
        composerTab.firstSendPreparing === true ||
        composerTab.failedFirstSend !== undefined ||
        transcript?.pendingTurnTimerId !== undefined ||
        transcript?.startingTurnUserMessageId !== undefined);
    const cloudChat =
      feedbackProjectId !== undefined && isWebCoreScope(feedbackProjectId);
    const billingGated =
      billingGateShown &&
      !hideComposer &&
      !firstTurnUnderway &&
      !cloudChat &&
      !canRetryDefault;
    return (
      <ComposerNoticeScope scopeKey={noticeScopeKey}>
        <div ref={cancelShortcutFallbackRootRef} className="contents">
          {recoveryScope && !readOnly && (
            <DesktopBotHeldTaskNotice
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
            />
          )}
          {recoveryScope && !readOnly && (
            <DesktopBotSignInNotices
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
            />
          )}
          {recoveryScope && !readOnly && (
            <WorkflowUploadApprovals
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
            />
          )}
          {billingGated && <BillingGateNoticeSlot />}
          <div
            className={`flex min-h-0 flex-1 flex-col ${emptyStateCenter ? 'px-4 pt-6' : 'p-6'}`}
          >
            <div
              className={`flex min-h-0 flex-1 ${emptyStateCenter ? 'overflow-y-auto' : 'items-center justify-center'}`}
            >
              {billingGated ? (
                <div className="mx-auto my-auto w-full max-w-[var(--chat-reading-width)] py-4">
                  <DesktopBillingSetupGate
                    surface="chat"
                    {...(feedbackProjectId !== undefined
                      ? { projectId: feedbackProjectId }
                      : {})}
                    composerRef={cancelShortcutFallbackRootRef}
                    onReturnFocus={(): void => {
                      cancelShortcutFallbackRootRef.current
                        ?.querySelector<HTMLElement>(
                          '[data-chat-composer-root] [contenteditable="true"]',
                        )
                        ?.focus();
                    }}
                  />
                </div>
              ) : heldTask !== null ? (
                <div className="mx-auto mt-auto w-full max-w-[var(--chat-reading-width)] py-4">
                  {heldTask.firstMessage !== undefined && (
                    <BotHeldTaskQueuedMessage text={heldTask.firstMessage} />
                  )}
                </div>
              ) : emptyStateCenter ? (
                <div
                  className={`${emptyStateCenterPlacement === 'center' ? 'my-auto' : 'mt-auto'} w-full py-4`}
                >
                  {emptyStateCenter}
                </div>
              ) : (
                <div className="my-auto w-full py-4">
                  {botEmptyState ?? <ChatEmptyState />}
                  {transcriptFooter === null ? null : (
                    <div className="mx-auto w-full max-w-[var(--chat-reading-width)] pt-6">
                      {transcriptFooter}
                    </div>
                  )}
                </div>
              )}
            </div>
            {!billingGated && heldTask === null && (
              <div className="mx-auto w-full max-w-[var(--chat-reading-width)] chat-width-transition">
                {emptyStateSuggestions}
              </div>
            )}
          </div>
          {recoveryScope && (readOnly || billingGated) && (
            <FallbackChatStateNotices
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
              chatId={approvalChatId}
            />
          )}
          {!hideComposer && !billingGated && (
            <ChatInput
              allowCursor={allowCursor}
              cancelShortcutTargetRootRef={cancelShortcutFallbackRootRef}
              tab={composerTab}
              userMessageHistory={userMessageHistory}
              beforeComposer={beforeComposer}
              interfaceModeControl={interfaceModeControl}
              extraFileReferences={extraFileReferences}
              targetOverride={targetOverride}
              nativeSessionComposer={nativeSessionComposer}
              hidePlanMode={hidePlanMode}
              hideDirectoryPicker={hideDirectoryPicker}
              disableTerminalMode={disableTerminalMode}
              disableFileTypeahead={disableFileTypeahead}
              lockedSkillRefs={lockedSkillRefs}
              offerNewChatRemoval={offerNewChatRemoval}
              onSendMessage={onSendMessage}
            />
          )}
        </div>
      </ComposerNoticeScope>
    );
  }

  return (
    <ComposerNoticeScope scopeKey={noticeScopeKey}>
      <ComposerWorkDrawerProvider>
        <ComposerTrayProvider enabled={!hideComposer}>
          {recoveryScope && !readOnly && (
            <DesktopBotHeldTaskNotice
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
            />
          )}
          {recoveryScope && !readOnly && (
            <DesktopBotSignInNotices
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
            />
          )}
          {recoveryScope && !readOnly && (
            <WorkflowUploadApprovals
              projectId={recoveryScope.projectId}
              worktreeId={recoveryScope.worktreeId}
            />
          )}
          <div
            ref={cancelShortcutFallbackRootRef}
            className="contents"
            data-find-surface="chat"
            data-find-scope={transcript.id}
          >
            <div
              ref={searchHostRef}
              tabIndex={-1}
              className="relative flex min-h-0 flex-1 flex-col outline-none"
            >
              <Suspense
                fallback={
                  <div className="flex min-h-0 flex-1 items-center justify-center">
                    <LoadingSpinner tone="secondary" />
                  </div>
                }
              >
                <LegacyTranscriptSearchContext.Provider
                  value={searchOpen && !canonicalSearchEnabled}
                >
                  <LiveShareCommentActionsContext.Provider
                    value={liveShareComments.actions}
                  >
                    <LiveSharePeopleContext.Provider
                      value={liveShareComments.people}
                    >
                      <ChatMessageList
                        composerBelow={!readOnly}
                        canonicalSearch={canonicalSearchEnabled}
                        searchSelection={transcriptSearch.selection}
                        pagingControls={pageControls}
                        transcriptTurns={transcript.transcriptWindow?.turns}
                        transcriptMessageOrdinals={
                          transcript.transcriptWindow?.messageOrdinals
                        }
                        onLoadTurn={loadTurn}
                        turnPageId={turnPageId}
                        turnLoading={pageLoading}
                        turnError={pageError}
                        messages={liveShareComments.messages}
                        loadedBytesEstimate={estimateTranscriptWindowBytes(
                          transcript.transcript ?? {
                            committedByteLength: 0,
                            committedMessageCount: 0,
                          },
                          transcript.messages.length,
                        )}
                        pendingTurnTimerId={transcript.pendingTurnTimerId}
                        startingTurnUserMessageId={
                          transcript.startingTurnUserMessageId
                        }
                        startingTurnPresentationKey={
                          transcript.startingTurnPresentationKey
                        }
                        waitingForApproval={waitingForApproval}
                        queuedMessages={transcript.queuedMessages}
                        chatId={transcript.id}
                        agentUsage={transcript.agentUsage}
                        turnDiffs={transcript.turnDiffs}
                        memoryByMessageId={transcript.memoryByMessageId}
                        onClearQueuedMessage={onClearQueuedMessage}
                        onForceQueuedMessage={onForceQueuedMessage}
                        onEditQueuedMessage={onEditQueuedMessage}
                        pendingQueuedMessageEditId={
                          transcript.pendingQueuedMessageEditId
                        }
                        editingQueuedMessageIndex={
                          transcript.editingQueuedMessageIndex
                        }
                        onResetToPoint={readOnly ? undefined : onResetToPoint}
                        targetOverride={targetOverride}
                        hideBranchActions={hideBranchActions}
                        containerRef={messageContainerRef}
                        searchActive={searchOpen}
                        suppressAutoScroll={searchOpen && search.totalCount > 0}
                        scheduledMessages={scheduledMessages}
                        onEditScheduledMessage={onEditScheduledMessage}
                        onClearScheduledMessage={onClearScheduledMessage}
                        onSendScheduledMessageNow={onSendScheduledMessageNow}
                        editingScheduledMessageId={editingScheduledMessageId}
                        runningScheduledMessageIds={runningScheduledMessageIds}
                        enableForkedFromLink
                      />
                    </LiveSharePeopleContext.Provider>
                  </LiveShareCommentActionsContext.Provider>
                </LegacyTranscriptSearchContext.Provider>
              </Suspense>
              {scheduledMessageError && (
                <Surface variant="section" boundary="top">
                  <div className="px-4 py-2">
                    <ErrorBanner
                      errorSource="chat-scheduled-message-error"
                      error={scheduledMessageError}
                      className=""
                      testId="chat-scheduled-message-error"
                    />
                  </div>
                </Surface>
              )}
            </div>
            {recoveryScope && readOnly && (
              <FallbackChatStateNotices
                projectId={recoveryScope.projectId}
                worktreeId={recoveryScope.worktreeId}
                chatId={approvalChatId}
              />
            )}
            {!hideComposer && (
              <QueuedEditComposerSlot editor={queuedMessageEditor}>
                <ChatInput
                  allowCursor={allowCursor}
                  cancelShortcutTargetRootRef={cancelShortcutFallbackRootRef}
                  tab={composerTab}
                  userMessageHistory={userMessageHistory}
                  beforeComposer={beforeComposer}
                  interfaceModeControl={interfaceModeControl}
                  extraFileReferences={extraFileReferences}
                  targetOverride={targetOverride}
                  nativeSessionComposer={nativeSessionComposer}
                  hidePlanMode={hidePlanMode}
                  hideDirectoryPicker={hideDirectoryPicker}
                  disableTerminalMode={disableTerminalMode}
                  disableFileTypeahead={disableFileTypeahead}
                  lockedSkillRefs={lockedSkillRefs}
                  offerNewChatRemoval={offerNewChatRemoval}
                  onSendMessage={onSendMessage}
                />
              </QueuedEditComposerSlot>
            )}
          </div>
        </ComposerTrayProvider>
      </ComposerWorkDrawerProvider>
    </ComposerNoticeScope>
  );
}
