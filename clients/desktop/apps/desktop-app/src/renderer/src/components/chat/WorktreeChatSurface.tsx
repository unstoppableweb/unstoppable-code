import { TerminalChatControls } from '@canopy/ui-shared/components/chat';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import { ComposerNoticeScope } from '@canopy/ui-shared/components';
import { ComposerWorkDrawerProvider } from './composer-work-drawer-context';
import { useScopeCapabilities } from '@/hooks/useScopeCapabilities';
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ChatPanel as SharedChatPanel,
  type ChatComposerHostControls,
  type ChatTranscriptHostControls,
} from '@canopy/ui-app/chat-panel';
import { useChatStore as useSharedChatStore } from '@canopy/app-state';
import { offersQueuedRunNow } from '@canopy/app-core';
import { projectPersistedChatTranscript } from '@canopy/desktop-shared/remote-control/persisted-chat-projection';
import {
  type AppAdvisorJson,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { usePanelOwnerDocument } from '@/lib/panels/panel-owner-document';
import { useCanopyDesktopSuggestedPromptsEnabled } from '@/hooks/useCanopyDesktopSuggestedPromptsEnabled';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { createEmptySelections } from '@/lib/pluginSelections';
import { useResolvedChatPluginSelections } from '@/hooks/useResolvedChatPluginSelections';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import {
  SuggestedPromptChips,
  SuggestedPromptsPlaceholder,
} from '@/components/suggestions/SuggestedPromptChips';
import { useSuggestedPrompts } from '@/components/suggestions/useSuggestedPrompts';
import { isCoworkChatTarget } from '@/lib/cowork';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useBlueprintCatalog } from '@/hooks/useBlueprintCatalog';
import { ChatInterfaceModeToggle } from './ChatInterfaceModeToggle';
import type { ChatInterfaceModeControl } from './chatInterfaceModes';
import { ClaudeTerminalForkButton } from './ClaudeTerminalForkButton';
import { ChatWatcherButton } from '@/components/watchers/ChatWatcherButton';
import { ClaudeCodeTerminalExperience } from './ClaudeCodeTerminalExperience';
import { ClaudeTerminalApprovalDock } from './ClaudeTerminalApprovalDock';
import { ChatContent } from './ChatContent';
import { ChatInput } from './ChatInput';
import { VoiceModeViewHost } from '@canopy/ui-app/voice';
import { BrandLogo } from '@/components/BrandLogo';
import { TryItSetupPaneHost } from './TryItSetupPaneHost';
import type { ActiveComposerView, ActiveTranscriptView } from './types';
import { useUserMessageHistory } from './useUserMessageHistory';
import { useWorktreeChatTabSurfaceState } from './useWorktreeChatSurfaceState';
import { useQueuedMessageComposerEditor } from './useQueuedMessageComposerEditor';
import { SHARED_CHAT_TRANSCRIPT_PROJECTION_ENABLED } from './shared-chat-projection-gate';
import { markSuggestedPromptInserted } from '@/lib/chatMessageSendTelemetry';

const NO_PROJECTED_MESSAGES: ReturnType<typeof projectPersistedChatTranscript> =
  [];

interface WorktreeChatSurfaceProps {
  chatTabId: string;
  worktreeSelection?: WorktreeSelection | null;
  visible: boolean;
  isActivePanel: boolean;
  isVisiblePanel?: boolean;
  emptyStateCenter?: ReactNode;
}

export const WorktreeChatSurface = memo(function WorktreeChatSurface({
  chatTabId,
  worktreeSelection,
  visible,
  isActivePanel,
  isVisiblePanel = isActivePanel,
  emptyStateCenter: hostEmptyStateCenter,
}: WorktreeChatSurfaceProps): JSX.Element | null {
  const {
    selectedWorktree,
    tabExists,
    isActiveTab,
    transcript,
    composerTab,
    interfaceContext,
    claudeTerminalRuntime,
    claudeTerminalTurnState,
    claudeTerminalActiveTurn,
    terminalBusy,
    isClaudeCodeChatMode,
    chatActiveTabReport,
    scheduledMessages,
    editingScheduledId,
    setEditingScheduledId,
    runningScheduledIds,
    scheduledMessageError,
    handleResetToPoint,
    handleClearQueuedMessage,
    handleForceQueuedMessage,
    handleEditQueuedMessage,
    handleSaveQueuedMessage,
    handleSaveScheduledMessage,
    handleClearScheduledMessage,
    handleSendScheduledMessageNow,
  } = useWorktreeChatTabSurfaceState(chatTabId, worktreeSelection);
  const readOnly = useWorkspaceIsReadOnly();
  const selectedProjectId = selectedWorktree?.projectId;
  const {
    chatInterfaceModes,
    chatQueueCancel,
    chatQueueEdits,
    chatQueueRunNow,
    chatResetToPoint,
    chatTabFork,
    terminalPty,
  } = useScopeCapabilities({
    projectId: selectedProjectId ?? '',
  });
  const terminalMode =
    isClaudeCodeChatMode &&
    !readOnly &&
    terminalPty &&
    !isPairedComputerTask(selectedProjectId);
  const allowCursor = useProjectsStore(
    (state) =>
      (selectedProjectId !== undefined && isBotProjectId(selectedProjectId)) ||
      (selectedProjectId !== undefined &&
        isCoworkChatTarget(selectedProjectId)) ||
      state.projects.some(
        (project) =>
          project.id === selectedProjectId &&
          project.type !== 'cowork' &&
          project.worktrees.some(
            (worktree) => worktree.uuid === selectedWorktree?.worktreeId,
          ),
      ),
  );
  const setChatInterfaceMode = useChatStore((s) => s.setChatInterfaceMode);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const cancelSession = useChatStore((s) => s.cancelSession);
  const cancelShortcutTargetRootRef = useRef<HTMLDivElement | null>(null);
  const [voiceModeHost, setVoiceModeHost] = useState<HTMLElement | null>(null);
  const cancelShortcutOwnerDocument = usePanelOwnerDocument();
  const userMessageHistory = useUserMessageHistory(transcript);
  const queuedMessageEditor = useQueuedMessageComposerEditor({
    queuedMessages: transcript?.queuedMessages,
    editingQueuedMessageIndex: transcript?.editingQueuedMessageIndex,
    autoFocus: transcript?.editingQueuedMessageFocusAllowed,
    ...(readOnly
      ? {}
      : {
          onCancelEditQueuedMessage: (): void => handleEditQueuedMessage(null),
          onSaveEditQueuedMessage: handleSaveQueuedMessage,
          onCancelEditScheduledMessage: (): void => setEditingScheduledId(null),
          onSaveEditScheduledMessage: handleSaveScheduledMessage,
        }),
    scheduledMessages,
    editingScheduledMessageId: editingScheduledId,
    composerTab,
    scheduleEnabled: !isPairedComputerId(selectedProjectId ?? ''),
    pickersEnabled: !isPairedComputerId(selectedProjectId ?? ''),
  });

  const transcriptEmpty =
    !transcript ||
    (transcript.messages.length === 0 &&
      transcript.queuedMessages.length === 0 &&
      !scheduledMessages.some(
        (scheduled) => scheduled.scheduleKind === 'one_time',
      ));
  const suggestedPromptsFlagEnabled = useCanopyDesktopSuggestedPromptsEnabled();
  const composerHasText = useChatStore(
    (s) => s.composerTextPresent[chatTabId] === true,
  );
  const isCoworkChat = isCoworkChatTarget(selectedWorktree?.projectId ?? '');
  const resolvedSelections = useResolvedChatPluginSelections(
    selectedWorktree?.projectId ?? null,
    selectedWorktree?.worktreeId ?? null,
    chatTabId,
  );
  const coworkProjectId = isCoworkChatTarget(selectedWorktree?.projectId ?? '')
    ? (selectedWorktree?.projectId ?? null)
    : null;
  const coworkProject = useStandaloneChatStore((state) =>
    coworkProjectId === null
      ? undefined
      : state.chatProjects.find((project) => project.id === coworkProjectId),
  );
  const projectStarterPrompts = coworkProject?.starterPrompts;
  const seededFromBlueprintExternalId =
    coworkProject?.seededFromBlueprintExternalId;
  const blueprintCatalog = useBlueprintCatalog(
    coworkProjectId !== null && seededFromBlueprintExternalId !== undefined,
  );
  const seedingBlueprint =
    seededFromBlueprintExternalId === undefined
      ? undefined
      : blueprintCatalog.blueprints.find(
          (blueprint) => blueprint.externalId === seededFromBlueprintExternalId,
        );
  const seedingBlueprintStarterPrompts =
    seedingBlueprint?.document.starterPrompts;
  const suggestionsEnabled =
    suggestedPromptsFlagEnabled &&
    !readOnly &&
    isCoworkChat &&
    !composerHasText &&
    Boolean(selectedWorktree) &&
    (selectedWorktree?.projectId === undefined ||
      !isBotProjectId(selectedWorktree.projectId)) &&
    !isClaudeCodeChatMode &&
    transcriptEmpty &&
    visible;
  const {
    prompts: suggestedPrompts,
    reservedCount: suggestedPromptsReservedCount,
  } = useSuggestedPrompts(
    suggestionsEnabled ? (resolvedSelections ?? createEmptySelections()) : null,
    {
      surface: coworkProjectId === null ? 'chat' : 'cowork',
      seedKey: chatTabId,
      keepWhileAppRuns: true,
      localInventory:
        !isWebCoreScope(selectedWorktree?.projectId ?? '') &&
        !isPairedComputerId(selectedWorktree?.projectId ?? ''),
      ...(coworkProjectId === null
        ? {}
        : {
            starterPrompts: projectStarterPrompts,
            seedingBlueprintStarterPrompts,
          }),
    },
  );

  const targetProjectId = selectedWorktree?.projectId;
  const targetWorktreeId = selectedWorktree?.worktreeId;
  const targetOverride = useMemo(
    () =>
      targetProjectId === undefined || targetWorktreeId === undefined
        ? undefined
        : {
            projectId: targetProjectId,
            worktreeId: targetWorktreeId,
            chatId: chatTabId,
          },
    [targetProjectId, targetWorktreeId, chatTabId],
  );
  const canopyNativeBusy = composerTab?.status === 'streaming';
  const interfaceModeControl = useMemo(
    (): ChatInterfaceModeControl | undefined =>
      !readOnly &&
      chatInterfaceModes === true &&
      interfaceContext?.providerIsClaude &&
      targetProjectId !== undefined &&
      targetWorktreeId !== undefined
        ? {
            mode: interfaceContext.interfaceMode,
            onChange: (next): void => {
              void setChatInterfaceMode(interfaceContext.chatId, next, {
                projectId: targetProjectId,
                worktreeId: targetWorktreeId,
              });
            },
            providerIsClaude: interfaceContext.providerIsClaude,
            canopyNativeBusy,
            claudeTerminalTurnState,
            claudeTerminalBusy: terminalBusy,
          }
        : undefined,
    [
      chatInterfaceModes,
      readOnly,
      interfaceContext,
      targetProjectId,
      targetWorktreeId,
      setChatInterfaceMode,
      canopyNativeBusy,
      claudeTerminalTurnState,
      terminalBusy,
    ],
  );

  if (!selectedWorktree || !tabExists) {
    return null;
  }

  return (
    <>
      {isActiveTab && chatActiveTabReport !== null && (
        <ActiveChatTabUiStateReporter value={chatActiveTabReport} />
      )}
      <div
        ref={setVoiceModeHost}
        className="@container/try-it relative flex min-h-0 min-w-0 flex-1"
        data-chat-surface=""
      >
        <VoiceModeViewHost
          element={voiceModeHost}
          title={composerTab?.title ?? null}
          renderProductMark={renderVoiceModeProductMark}
        >
          {terminalMode &&
          composerTab?.queuedHookPlaceholder !== true &&
          interfaceContext ? (
            <div
              ref={cancelShortcutTargetRootRef}
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="pointer-events-none absolute right-3 bottom-2 z-20 flex items-center gap-2">
                  {claudeTerminalRuntime?.sdkSessionId ? (
                    <TerminalChatControls>
                      {claudeTerminalActiveTurn && (
                        <ChatWatcherButton
                          projectId={selectedWorktree.projectId}
                          worktreeId={selectedWorktree.worktreeId}
                          chatId={interfaceContext.chatId}
                        />
                      )}
                      {chatTabFork === true && (
                        <ClaudeTerminalForkButton
                          projectId={selectedWorktree.projectId}
                          worktreeId={selectedWorktree.worktreeId}
                          chatId={interfaceContext.chatId}
                          sdkSessionId={claudeTerminalRuntime.sdkSessionId}
                        />
                      )}
                    </TerminalChatControls>
                  ) : null}
                  <div className="pointer-events-auto">
                    <ChatInterfaceModeToggle
                      mode={interfaceContext.interfaceMode}
                      onChange={(next): void => {
                        void setChatInterfaceMode(
                          interfaceContext.chatId,
                          next,
                          {
                            projectId: selectedWorktree.projectId,
                            worktreeId: selectedWorktree.worktreeId,
                          },
                        );
                      }}
                      providerIsClaude={interfaceContext.providerIsClaude}
                      canopyNativeBusy={composerTab?.status === 'streaming'}
                      claudeTerminalTurnState={claudeTerminalTurnState}
                      claudeTerminalBusy={terminalBusy}
                      floating
                    />
                  </div>
                </div>
                {visible ? (
                  <ClaudeCodeTerminalExperience
                    projectId={selectedWorktree.projectId}
                    worktreeId={selectedWorktree.worktreeId}
                    chatId={interfaceContext.chatId}
                    isActivePanel={isActivePanel}
                    cancelShortcutOwnerDocument={cancelShortcutOwnerDocument}
                    cancelShortcutTargetRootRef={cancelShortcutTargetRootRef}
                    assistantMode={
                      isBotProjectId(selectedWorktree.projectId)
                        ? 'app-advisor'
                        : undefined
                    }
                  />
                ) : null}
              </div>
              <ClaudeTerminalApprovalDock
                projectId={selectedWorktree.projectId}
                worktreeId={selectedWorktree.worktreeId}
                chatId={interfaceContext.chatId}
                terminalId={claudeTerminalRuntime?.terminalId}
                ownerDocument={cancelShortcutOwnerDocument}
              />
            </div>
          ) : (
            <div
              ref={cancelShortcutTargetRootRef}
              data-chat-drop-zone
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <ComposerNoticeScope scopeKey={chatTabId}>
                <ComposerWorkDrawerProvider>
                  <DesktopSharedChatPanelBridge
                    chatId={chatTabId}
                    selectedWorktree={selectedWorktree}
                    transcript={transcript}
                    composerTab={composerTab}
                    onSend={(text): void => {
                      const pairedFence = mintFenceTokenFor(
                        targetOverride?.projectId ?? '',
                      );
                      void sendMessage(
                        text,
                        undefined,
                        targetOverride,
                        undefined,
                        {
                          ...(pairedFence
                            ? { pairedFence }
                            : { personalPrompt: true }),
                          writtenByPerson: true,
                        },
                      );
                    }}
                    onStop={(): void => {
                      void cancelSession(targetOverride);
                    }}
                    hostQueuedMessageEditor={queuedMessageEditor}
                    renderTranscript={() => (
                      <ChatContent
                        allowCursor={allowCursor}
                        transcript={transcript}
                        composerTab={composerTab}
                        targetOverride={targetOverride}
                        nativeSessionComposer
                        hideComposer
                        hideBranchActions={readOnly}
                        searchShortcutActive={isActivePanel}
                        findSurfaceVisible={isVisiblePanel}
                        interfaceModeControl={interfaceModeControl}
                        {...(readOnly || chatQueueCancel === false
                          ? {}
                          : { onClearQueuedMessage: handleClearQueuedMessage })}
                        {...(readOnly || chatQueueEdits !== true
                          ? {}
                          : { onEditQueuedMessage: handleEditQueuedMessage })}
                        {...(readOnly ||
                        !offersQueuedRunNow({ chatQueueEdits, chatQueueRunNow })
                          ? {}
                          : { onForceQueuedMessage: handleForceQueuedMessage })}
                        {...(readOnly || chatResetToPoint !== true
                          ? {}
                          : { onResetToPoint: handleResetToPoint })}
                        scheduledMessages={scheduledMessages}
                        onEditScheduledMessage={setEditingScheduledId}
                        onClearScheduledMessage={handleClearScheduledMessage}
                        onSendScheduledMessageNow={
                          handleSendScheduledMessageNow
                        }
                        editingScheduledMessageId={editingScheduledId}
                        runningScheduledMessageIds={runningScheduledIds}
                        scheduledMessageError={scheduledMessageError}
                        emptyStateCenter={hostEmptyStateCenter}
                        emptyStateSuggestions={
                          suggestionsEnabled && suggestedPrompts.length > 0 ? (
                            <SuggestedPromptChips
                              prompts={suggestedPrompts}
                              surface={
                                coworkProjectId === null ? 'chat' : 'cowork'
                              }
                              onSelect={(prompt): void => {
                                const detail: InsertChatTextDetail = {
                                  text: prompt.text,
                                  targetTabId: chatTabId,
                                };
                                document.dispatchEvent(
                                  new CustomEvent(INSERT_CHAT_TEXT_EVENT, {
                                    detail,
                                  }),
                                );
                                markSuggestedPromptInserted(chatTabId);
                              }}
                            />
                          ) : suggestionsEnabled ? (
                            <SuggestedPromptsPlaceholder
                              count={suggestedPromptsReservedCount}
                              surface={
                                coworkProjectId === null ? 'chat' : 'cowork'
                              }
                            />
                          ) : undefined
                        }
                      />
                    )}
                    renderComposer={() =>
                      readOnly ? null : (
                        <ChatInput
                          allowCursor={allowCursor}
                          tab={composerTab}
                          userMessageHistory={userMessageHistory}
                          interfaceModeControl={interfaceModeControl}
                          targetOverride={targetOverride}
                          nativeSessionComposer
                          disableTerminalMode={!terminalPty}
                          composerShortcutsEnabled={isActivePanel}
                          cancelShortcutOwnerDocument={
                            cancelShortcutOwnerDocument
                          }
                          cancelShortcutTargetRootRef={
                            cancelShortcutTargetRootRef
                          }
                        />
                      )
                    }
                  />
                </ComposerWorkDrawerProvider>
              </ComposerNoticeScope>
            </div>
          )}
          {isPairedComputerId(selectedWorktree.projectId) ? null : (
            <TryItSetupPaneHost
              projectId={selectedWorktree.projectId}
              worktreeId={selectedWorktree.worktreeId}
              chatId={chatTabId}
              visible={visible}
            />
          )}
        </VoiceModeViewHost>
      </div>
    </>
  );
});

interface DesktopSharedChatPanelBridgeProps {
  chatId: string;
  selectedWorktree: WorktreeSelection;
  transcript: ActiveTranscriptView | null;
  composerTab: ActiveComposerView | null;
  onSend: (text: string) => void;
  onStop: () => void;
  hostQueuedMessageEditor: ReactElement | null;
  renderTranscript: (controls: ChatTranscriptHostControls) => ReactNode;
  renderComposer: (controls: ChatComposerHostControls) => ReactNode;
}

export function DesktopSharedChatPanelBridge({
  chatId,
  selectedWorktree,
  transcript,
  composerTab,
  onSend,
  onStop,
  hostQueuedMessageEditor,
  renderTranscript,
  renderComposer,
}: DesktopSharedChatPanelBridgeProps): JSX.Element {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const hydrateSharedThread = useSharedChatStore((s) => s.hydrate);
  const projectionSource = SHARED_CHAT_TRANSCRIPT_PROJECTION_ENABLED
    ? transcript?.messages
    : undefined;
  const projectedMessages = useMemo(
    () =>
      !SHARED_CHAT_TRANSCRIPT_PROJECTION_ENABLED
        ? NO_PROJECTED_MESSAGES
        : projectPersistedChatTranscript({
            scope: 'worktree',
            workspaceLocalId: selectedWorktree.projectId,
            worktreeLocalId: selectedWorktree.worktreeId,
            chatId,
            messages: projectionSource ?? [],
          }),
    [
      chatId,
      selectedWorktree.projectId,
      selectedWorktree.worktreeId,
      projectionSource,
    ],
  );
  const sharedThinkingLevel = composerTab?.thinkingLevel ?? 'high';

  useEffect(() => {
    hydrateSharedThread(chatId, projectedMessages, {
      replaceMessages: SHARED_CHAT_TRANSCRIPT_PROJECTION_ENABLED,
      status: composerTab?.status ?? 'idle',
      error: composerTab?.error ?? null,
      turnActive: composerTab?.status === 'streaming',
      route: {
        scope: 'worktree',
        workspaceLocalId: selectedWorktree.projectId,
        worktreeLocalId: selectedWorktree.worktreeId,
      },
      settings: {
        planMode: composerTab?.planMode ?? false,
        proposalMode: composerTab?.proposalMode ?? 'optional',
        thinkingLevel: sharedThinkingLevel,
        pendingPlanExit: composerTab?.pendingPlanExit,
      },
    });
  }, [
    chatId,
    composerTab?.error,
    composerTab?.pendingPlanExit,
    composerTab?.planMode,
    composerTab?.proposalMode,
    composerTab?.status,
    hydrateSharedThread,
    projectedMessages,
    selectedWorktree.projectId,
    selectedWorktree.worktreeId,
    sharedThinkingLevel,
  ]);

  return (
    <SharedChatPanel
      chatId={chatId}
      providerType={composerTab?.providerType}
      onSend={(text): void => {
        onSend(text);
      }}
      onStop={onStop}
      hostQueuedMessageEditor={hostQueuedMessageEditor}
      renderTranscript={renderTranscript}
      renderComposer={renderComposer}
    />
  );
}

function renderVoiceModeProductMark(size: number): ReactNode {
  return <BrandLogo size={size} aria-hidden />;
}

function ActiveChatTabUiStateReporter({
  value,
}: {
  value: AppAdvisorJson;
}): null {
  useCurrentUiStateReporter('chat.activeTab', value);
  return null;
}
