'use client';
import { useRouter } from 'next/navigation';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';

import {
  AutomaticResumesProvider,
  automaticProjectedResumes,
  outputlessProjectedAutoResumes,
} from '@canopy/ui-shared/components/chat';
import { resumeFailureUserIndex } from '@canopy/protocol/session-recovery';
import {
  ComposerNoticeRank,
  InterruptedCreditRefusalsProvider,
  SessionResumeNotice,
} from '@canopy/ui-shared/components';
import { carriedComposerDrafts } from '@/lib/remote-control/composer-draft-cache';
import {
  BufferedSendFailure,
  type ReturnedSend,
} from '@/lib/remote-control/returned-sends';
import {
  chatDraftText,
  firstChatSendOf,
  keepReturnedSend,
  moveChatDraft,
  returnSentFiles,
  saveChatDraft,
  saveFirstChatSend,
  useChatDraftKey,
  type FirstChatSend,
} from '@/lib/remote-control/chat-drafts';
import { cloudFileReferencesForEditor } from '@/lib/remote-control/remote-file-references';
import { RemoteControlFailureRecoveryPanel } from './chat/remote-control-failure-recovery';
import {
  useArchiveScheduleCheck,
  type ArchiveScheduleCheckTarget,
} from './use-archive-schedule-check';
import { RemoteControlCommandFailure } from '@/lib/remote-control/command-completion';

import {
  ClaudeModsSkippedHostProvider,
  type ClaudeModsSkippedHost,
} from '@canopy/ui-app/capability';
import type { OnboardingTipContext } from '@canopy/ui-app/onboarding-tips';
import { NEW_WORKTREE_DISPLAY_NAME } from '@canopy/protocol/worktree-branch-names';
import { composerThinkingLevel as clampComposerThinkingLevel } from './chat/composer-controls-view';
import { buildRemoteControlFirstMessageWithdrawCommand } from '@/lib/remote-control/state-mutation-service';

import {
  createCloudSubmissionTiming,
  bindCloudSubmissionTiming,
  cloudSubmissionTiming,
} from '@/lib/cloud-client/cloud-turn-latency';
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  isOptimisticMessage,
  useCanopyClient,
  useChatStore,
  useChatStoreApi,
  useOnboardingTipsStore,
  useWorkspaceCapabilities,
  useDelegationPagesStore,
  computeIncrementalTurnGroups,
  createEmptyTurnGroupCache,
} from '@canopy/app-state';
import type { PrimaryReadTarget, TranscriptReadSource } from '@canopy/app-core';
import { requestChatComposerText } from '@canopy/app-core';
import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnGroup,
  RemoteControlPluginSaveBase,
} from '@canopy/protocol/remote-control/shell';
import {
  placeAgentActivity,
  type AgentArtifactReceiptV1,
} from '@canopy/protocol/agent-artifacts';
import {
  AgentArtifactTileHostProvider,
  collectTurnAgentArtifacts,
  PipelineRunReceiptHostProvider,
  TurnAgentArtifacts,
  type AgentArtifactTileHost,
} from '@canopy/ui-app/agent-activity';
import { webAgentArtifactAction } from './chat/web-agent-artifact-tile-host';
import { useWebPipelineRunReceiptHost } from './chat/web-pipeline-run-receipt-host';
import {
  firstTurnHeader,
  trackStandaloneSubmission,
  type PendingStandaloneSend,
  type StandaloneSubmission,
} from '@/lib/remote-control/first-turn-header';
import { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';

const NO_LIVE_RUNS: ReadonlySet<string> = new Set();

const LEGACY_ARTIFACT_HOST: AgentArtifactTileHost = {
  resolveAction: webAgentArtifactAction,
};

import {
  ChatVisualHostProvider,
  composerDraftContentEquals,
  useGitHubStarPromptStore,
} from '@canopy/ui-app';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import {
  QueuedEditComposerSlot,
  QueuedMessageComposer,
  ClaudeConnectorNotice,
} from '@canopy/ui-app/chat-panel';
import type {
  AskUserQuestionInteraction,
  ChatPanelSendContext,
} from '@canopy/ui-app';
import {
  ChatMessageAttachmentInteractionProvider,
  ModelAccessRecoveryInteractionProvider,
  TranscriptFileLinkInteractionProvider,
  TurnFiles,
  TranscriptReadHostContext,
  ToolNamespaceContext,
  ToolOutputReaderContext,
  transcriptFieldUnavailable,
  type ToolOutputReader,
  type ToolOutputPage,
  type TranscriptReadHost,
} from '@canopy/ui-app';
import { useRemoteControlTranscriptReads } from './remote-control-transcript-reads-context';
import {
  renderRemoteControlDelegationChildRows,
  renderRemoteControlDelegationChildBlock,
} from './chat/remote-control-delegation-child-rows';
import {
  REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlChatThinkingSetting,
  type RemoteControlConnectionStatus,
  type RemoteControlCodeViewerSelection,
  type RemoteControlQueuedMessage,
  type RemoteControlChatCloudAttachmentRef,
} from '@canopy/protocol/remote-control/shell';

import {
  type ThinkingLevel,
  type ThinkingSetting,
} from '@canopy/protocol/thinking';
import type { CodexSpeed } from '@canopy/protocol/automations';
import { isSameModelSelection } from '@canopy/protocol/agents';
import {
  resolveModelSelectionMetadata,
  type AgentExecutionHarness,
} from '@canopy/protocol/models';
import { useRemoteControlWatcherDeletion } from './use-remote-control-watcher-deletion';
import { CLOUD_ID_PREFIX } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  buildRemoteControlChatCloseTabCommand,
  buildRemoteControlChatCreateTabCommand,
  buildRemoteControlChatSetFastModeCommand,
  buildRemoteControlChatSetModelCommand,
  buildRemoteControlChatSetPlanModeCommand,
  buildRemoteControlChatSetPluginSelectionsCommand,
  RemoteControlPluginSaveRefusedError,
  saveRemoteControlChatPluginSelections,
  saveRemoteControlStandalonePluginSelections,
  saveRemoteControlDeferredPluginPolicy,
  buildRemoteControlChatSetThinkingLevelCommand,
} from '@/lib/remote-control/state-mutation-service';
import {
  Stack,
  ScrollToBottomButton,
  TurnWorkHeader,
  QueuedMessageBubble,
  QueuedMessagesStallNotice,
  queuedMessagesStall,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  MESSAGE_NO_LONGER_EDITABLE_NOTICE,
  StreamingTranscript,
  UnsavedMessageEdits,
  useIsPhone,
  type UnsavedMessageEdit,
  ErrorBanner,
  MemoryHoldNotice,
  ErrorState,
  Surface,
  ChatEmptyState,
} from '@canopy/ui-shared/components';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';
import {
  queuedMessageForceKind,
  waitsForCreditsOnly,
} from '@canopy/ui-shared/lib/queued-message-force';
import { queuedEntryMoves } from '@canopy/ui-shared/lib';
import {
  GENERIC_SEND_FAILURE,
  SendFailureNotice,
  WITHDRAWN_FIRST_MESSAGE,
  isAuthoredSendFailure,
  sendFailureMessage,
  sendResultError,
} from './remote-control-send-failure-notice';
import { RemoteControlProgressStatus } from './remote-control-hydration-loading';
import {
  ChatInput,
  resolveModelOptionProviderType,
  resolveRemoteControlExecutionHarness,
} from './chat/chat-input';
import type { DirectoryPickerOption } from '@canopy/ui-app';
import {
  PluginsPickerDefaultsChangedError,
  PluginsPickerSaveRefusedError,
  type PluginsPickerSaveBase,
} from '@canopy/ui-app';
import { ChatTabBar } from './chat/chat-tab-bar';
import {
  readPersistedRemoteControlChatId,
  writePersistedRemoteControlChatId,
} from './remote-control-selection-persistence';
import {
  AttachmentSendDiscardedError,
  attachmentSendIdentity,
  completeAttachmentSendIdentity,
  rebindAttachmentSendIdentity,
} from '@/lib/remote-control/attachment-send-identity';
import { deleteCloudAttachment } from '@/lib/cloud-client/cloud-attachments';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { ChatMessageRenderer, TurnTimer } from './chat/message-renderer';
import { WebWorkflowAgentTranscript } from './chat/workflow-agent-transcript';
import { WorkflowAgentTranscriptViewContext } from '@canopy/ui-app/workflow-run';
import {
  buildChatSendPayload,
  hasInFlightTurn,
  resolveSendRepoId,
  selectChatMessagesByChatId,
  selectWorktreeChatListStatus,
  selectWorktreeChatSummaries,
} from './remote-control-chat-selectors';
import {
  buildStandaloneChatCancelRequest,
  buildStandaloneChatSendRequest,
  buildStandaloneChatSetModelRequest,
  selectStandaloneChatMessages,
} from './remote-control-standalone-chat-panel';
import {
  createOptimisticRemoteControlTurn,
  hasLiveStreamingTimer,
  mergeOptimisticChatMessages,
  pruneOptimisticChatMessages,
} from './remote-control-chat-optimistic';
import { snapshotChatMessages } from './remote-control-shared-chat-panel';
import { chatBackgroundTaskActions } from '@/lib/cloud-client/agent-tasks/cloud-background-task-actions';
import { useCloudChatBackgroundTasks } from '@/lib/cloud-client/agent-tasks/use-cloud-background-tasks';
import { useCloudChatTaskStops } from '@/lib/cloud-client/agent-tasks/use-cloud-task-stops';
import {
  AgentCardHeaderActionContext,
  chatAgentSentRunMessage,
  chatAgentSentRunText,
  type ChatAgentSentRunMessage,
} from '@canopy/ui-app';
import { AgentSentRunsProvider } from '@canopy/ui-shared';
import { useChatHistory } from './use-chat-history';
import { useRemoteControlAskUserQuestionInteraction } from './use-remote-control-ask-user-question-interaction';
import { useRemoteControlComposerQuestion } from './use-remote-control-composer-question';
import { useRemoteControlModelAccessRecoveryInteraction } from './use-remote-control-model-access-recovery';
import {
  createCreditRefusalScan,
  creditNoticeVisibility,
} from '@canopy/ui-shared/lib';
import { RemoteControlDeliveryList } from './remote-control-delivery-list';
import {
  FirstSteerNoteToggleProvider,
  useFirstSteerNoteArming,
} from '@canopy/ui-app/onboarding-tips';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type {
  RemoteControlChatMessageView,
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';
import { useBrandOptional } from '@/components/brand-provider';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { useCoworkRunningTurnSend } from './chat/use-cowork-running-turn-send';
import { useDirectChatVisualHost } from '@/lib/canopy-client/direct-chat-visual-host';
import { CloudChatSecrets } from '@/components/chat/cloud-chat-secrets';
import { cloudCapabilityCatalogWorkspaceId } from '@/lib/cloud-client/cloud-capability-catalog';
import { useMcpSignInOnAdd } from './mcp-sign-in-on-add';
import { conversationV2RequestEntryId } from '@/components/chat/conversation-v2-host-commands';
import { CloudBackgroundWorkCapNotice } from '@/components/chat/cloud-background-work-notices';
import { useCloudComposerQuestion } from '@/components/chat/use-cloud-composer-question';
import type { ChatSelectionChangeHandler } from './chat-selection-change';
import { provisionalWorktreeChatId } from './provisional-chat-id';
import {
  useQueuedHeldOn,
  useSelectedDirectComputerClient,
} from '@/components/chat/direct-remote-control-provider';
import { VoiceModeViewHost } from '@canopy/ui-app/voice';
import { BrandLogo } from '@/components/canopy-logo';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';

const REMOTE_CONTROL_QUEUED_CREDITS_OWNER: CreditsNoticeOwner = {
  kind: 'personal',
};
const REMOTE_CONTROL_QUEUED_CREDITS_PURCHASE: CreditsNoticePurchase = {
  kind: 'elsewhere',
};

function renderVoiceModeProductMark(size: number): ReactNode {
  return <BrandLogo size={size} aria-hidden />;
}

function RemoteControlPrimaryOutputProvider({
  source,
  epoch,
  children,
}: {
  readonly source?: TranscriptReadSource;
  readonly epoch: number;
  readonly children: ReactNode;
}): ReactNode {
  const store = useDelegationPagesStore();
  const reads = store((state) => state);
  const lifetime = useMemo(() => ({ source, epoch }), [source, epoch]);
  const lifetimes = useRef(new Map<typeof lifetime, Set<AbortController>>());
  useLayoutEffect(() => {
    const pending = new Set<AbortController>();
    const current = lifetimes.current;
    current.set(lifetime, pending);
    return () => {
      for (const controller of pending) controller.abort();
      current.delete(lifetime);
    };
  }, [lifetime]);
  const reader = useMemo<ToolOutputReader | null>(() => {
    const source = lifetime.source;
    if (!source) return null;
    return async (identity, offset, signal): Promise<ToolOutputPage> => {
      if (identity.kind !== 'row')
        throw new Error(transcriptFieldUnavailable('output'));
      const pending = lifetimes.current.get(lifetime);
      if (!pending || signal.aborted)
        throw new DOMException('Cancelled', 'AbortError');
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      pending.add(controller);
      const primary: PrimaryReadTarget = {
        kind: 'primary',
        chatId: source.scope.chatId,
      };
      try {
        const result = await reads.readContent(
          {
            ...source,
            target: primary,
            messageId: identity.messageId,
            blockOrdinal: identity.blockOrdinal,
            field: identity.field,
            fieldSource: 'logical',
            epoch: lifetime.epoch,
            offset,
            limit: 65536,
          },
          controller.signal,
        );
        if (
          lifetimes.current.get(lifetime) !== pending ||
          controller.signal.aborted ||
          (!result.ok && result.kind === 'cancelled')
        )
          throw new DOMException('Cancelled', 'AbortError');
        if (!result.ok)
          throw new Error(transcriptFieldUnavailable(identity.field));
        return result.value;
      } catch (error) {
        if (
          lifetimes.current.get(lifetime) !== pending ||
          controller.signal.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        )
          throw new DOMException('Cancelled', 'AbortError');
        throw new Error(transcriptFieldUnavailable(identity.field));
      } finally {
        signal.removeEventListener('abort', abort);
        pending.delete(controller);
      }
    };
  }, [reads, lifetime]);
  return (
    <ToolOutputReaderContext.Provider value={reader}>
      {children}
    </ToolOutputReaderContext.Provider>
  );
}

function RemoteControlTranscriptReadProviders({
  host,
  primaryContentReads,
  children,
}: {
  readonly host: TranscriptReadHost | null;
  readonly primaryContentReads: boolean;
  readonly children: ReactNode;
}): ReactNode {
  const source = primaryContentReads ? host?.source : undefined;
  const epoch = host?.epoch ?? 0;
  const brand = useBrandOptional();
  return (
    <TranscriptReadHostContext.Provider value={host}>
      <ToolNamespaceContext.Provider value={brand?.tools.namespace}>
        <RemoteControlPrimaryOutputProvider source={source} epoch={epoch}>
          <WorkflowAgentTranscriptViewContext.Provider
            value={WebWorkflowAgentTranscript}
          >
            {children}
          </WorkflowAgentTranscriptViewContext.Provider>
        </RemoteControlPrimaryOutputProvider>
      </ToolNamespaceContext.Provider>
    </TranscriptReadHostContext.Provider>
  );
}

function useStandaloneTranscriptReadHost(
  projectId: string | undefined,
  worktreeId: string,
  chatId: string | undefined,
  available: boolean,
  v2Available: boolean,
  epoch: number,
  archived: boolean,
): TranscriptReadHost | null {
  return useMemo(() => {
    if (
      !available ||
      !projectId ||
      !chatId ||
      archived ||
      projectId.startsWith(CLOUD_ID_PREFIX)
    )
      return null;
    return {
      source: { scope: { workspaceId: projectId, worktreeId, chatId } },
      renderRows: renderRemoteControlDelegationChildRows,
      renderBlock: renderRemoteControlDelegationChildBlock,
      v2Available,
      epoch,
    };
  }, [projectId, worktreeId, chatId, available, v2Available, epoch, archived]);
}

function hideCreditHeldForceAction(
  message: RemoteControlQueuedMessage,
): RemoteControlQueuedMessage {
  return waitsForCreditsOnly(message)
    ? { ...message, forceLocked: true }
    : message;
}

function TranscriptPendingNotice(): ReactNode {
  return (
    <div className="px-4">
      <RemoteControlProgressStatus testId="remote-control-chat-transcript-pending">
        Loading conversation…
      </RemoteControlProgressStatus>
    </div>
  );
}

interface SendFailure {
  chatId: string;
  message: string;
  authored?: boolean;
}

function generateClientChatId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function pluginSelectionsFingerprint(
  selections: RemoteControlChatTabPluginSelections | undefined,
): string {
  if (!selections) return '';
  const collectionIds = [...selections.collectionIds].sort();
  const skillRefs = selections.skillRefs
    .map((ref) => `${ref.sourceId}/${ref.skillName}`)
    .sort();
  const pluginRefs = selections.pluginRefs
    .map((ref) => `${ref.marketplaceId}/${ref.pluginName}`)
    .sort();
  const mcpServerRefs = (selections.mcpServerRefs ?? [])
    .map((ref) => `${ref.serverId}/${ref.configId}`)
    .sort();
  return JSON.stringify({
    collectionIds,
    skillRefs,
    pluginRefs,
    mcpServerRefs,
  });
}

function projectionConfirmsFastMode(
  summary:
    | Pick<RemoteControlChatSummaryEntity, 'speed' | 'fastMode'>
    | undefined,
  fastMode: boolean,
): boolean {
  return summary?.speed !== undefined
    ? summary.speed === (fastMode ? 'fast' : 'standard')
    : summary?.fastMode === fastMode;
}

function chatHasConversation(
  summary: RemoteControlChatSummaryEntity | undefined,
  loadedMessageCount: number,
): boolean {
  if (
    loadedMessageCount > 0 ||
    summary?.turnActive === true ||
    (summary?.chatTurnGroups?.length ?? 0) > 0
  )
    return true;
  return summary?.messageCount === undefined
    ? summary?.lastMessageRole !== undefined ||
        summary?.lastMessageAt !== undefined
    : summary.messageCount > 0;
}

interface RemoteControlChatViewProps {
  failureRetrySupported?: boolean;
  sessionId: string;
  state: RemoteControlSessionShellState;
  target: RemoteControlSidebarTarget;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  hydrating: boolean;
  transcriptPending?: boolean;
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  effectiveWorktreeChatId?: string;
  chatIdIsBound?: boolean;
  selectedWorktreeChat?: { worktreeLocalId: string; chatId: string };
  onSelectedChatIdChange?: ChatSelectionChangeHandler;
  hideChatTabBar?: boolean;
  onRegisterCreateChat?: (create: (() => void) | null) => void;
  emptyState?: ReactNode;
  onOpenCode?: (selection: RemoteControlCodeViewerSelection) => void;
  composerNotice?: (chatId: string) => ReactNode;
  onRetargetCreditRecovery?: (commandId: string, chatId: string) => void;
  renderLatestTurnAction?: (
    chatId: string,
    context: { readonly disabled: boolean },
  ) => ReactNode;
  transcriptEpochByChat?: Readonly<Record<string, number>>;
  snapshotMessagesAuthoritativeByChat?: Readonly<Record<string, boolean>>;
  sharedChatIds?: readonly string[];
  viewOnlySharedChatIds?: readonly string[];
  olderFormatChatIds?: readonly string[];
  accessLostSharedChatContainers?: Readonly<Record<string, string | null>>;
  pendingStandaloneSend?: PendingStandaloneSend;
}

interface BufferedFirstChatSend {
  userMessageId: string;
  giveBack: (chatId: string) => void;
  id: string;
  payload: Record<string, unknown>;
  attachments?: readonly RemoteControlChatCloudAttachmentRef[];
  attachmentAttempt?: { key: string; signature: string };
  resolveDelivery?: () => void;
  rejectDelivery?: (error: unknown) => void;
}

function discardBufferedFirstSend(
  buffered: BufferedFirstChatSend,
  chatId: string,
  reason: 'cancelled' | 'interrupted',
  webCore: WebCoreConnection | null,
  returnChatId?: string,
): void {
  if (buffered.attachmentAttempt)
    completeAttachmentSendIdentity(buffered.attachmentAttempt.key);
  void Promise.all(
    (buffered.attachments ?? []).map((attachment) =>
      deleteCloudAttachment({
        chatId,
        attachmentId: attachment.attachmentId,
        signal: AbortSignal.timeout(10_000),
        webCore,
      }).catch(() => undefined),
    ),
  ).then(() => {
    if (reason === 'cancelled' && buffered.attachmentAttempt === undefined) {
      buffered.resolveDelivery?.();
      return;
    }
    const discarded = new AttachmentSendDiscardedError(reason);
    buffered.rejectDelivery?.(
      returnChatId === undefined
        ? discarded
        : new BufferedSendFailure(returnChatId, discarded),
    );
  });
}

interface RefusedStandaloneSend {
  readonly draftKey: string;
  readonly uploads?: readonly RemoteControlChatCloudAttachmentRef[];
  readonly send: ReturnedSend;
}

interface PendingFirstSend {
  draftKey: string;
  startedChatId?: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  userMessageId: string;
  selectedChatId: string;
  buffered: BufferedFirstChatSend[];
  stopRequested: boolean;
  giveBack: () => void;
  optimisticLocalId?: string;
  commandId?: string;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  adopting: boolean;
  chatId?: string;
}

function clearPendingFirstSendDeadline(pending: PendingFirstSend): void {
  if (pending.deadlineTimer === undefined) return;
  clearTimeout(pending.deadlineTimer);
  pending.deadlineTimer = undefined;
}

export function RemoteControlChatView({
  failureRetrySupported = false,
  sessionId,
  state,
  target,
  visibleStatus,
  commandsDisabled,
  hydrating,
  transcriptPending = false,
  onSendCommand,
  effectiveWorktreeChatId,
  chatIdIsBound,
  selectedWorktreeChat,
  onSelectedChatIdChange,
  hideChatTabBar,
  onRegisterCreateChat,
  emptyState,
  onOpenCode,
  composerNotice,
  onRetargetCreditRecovery,
  renderLatestTurnAction,
  transcriptEpochByChat,
  snapshotMessagesAuthoritativeByChat,
  sharedChatIds,
  viewOnlySharedChatIds,
  olderFormatChatIds,
  accessLostSharedChatContainers,
  pendingStandaloneSend,
}: RemoteControlChatViewProps): ReactNode {
  if (target.kind === 'worktree') {
    return (
      <RemoteControlWorktreeChatView
        failureRetrySupported={failureRetrySupported}
        sessionId={sessionId}
        state={state}
        target={target}
        visibleStatus={visibleStatus}
        commandsDisabled={commandsDisabled}
        transcriptPending={transcriptPending}
        onSendCommand={onSendCommand}
        effectiveChatId={effectiveWorktreeChatId}
        chatIdIsBound={chatIdIsBound}
        shellSelectedChat={selectedWorktreeChat}
        onSelectedChatIdChange={onSelectedChatIdChange}
        hideChatTabBar={hideChatTabBar}
        onRegisterCreateChat={onRegisterCreateChat}
        onOpenCode={onOpenCode}
        composerNotice={composerNotice}
        onRetargetCreditRecovery={onRetargetCreditRecovery}
        renderLatestTurnAction={renderLatestTurnAction}
        transcriptEpochByChat={transcriptEpochByChat}
        snapshotMessagesAuthoritativeByChat={
          snapshotMessagesAuthoritativeByChat
        }
        sharedChatIds={sharedChatIds}
        viewOnlySharedChatIds={viewOnlySharedChatIds}
        olderFormatChatIds={olderFormatChatIds}
        accessLostSharedChatContainers={accessLostSharedChatContainers}
      />
    );
  }

  if (target.kind === 'standalone-chat') {
    return (
      <RemoteControlStandaloneChatView
        sessionId={sessionId}
        state={state}
        target={target}
        visibleStatus={visibleStatus}
        commandsDisabled={commandsDisabled}
        hydrating={hydrating}
        transcriptPending={transcriptPending}
        onSendCommand={onSendCommand}
        pendingSend={pendingStandaloneSend}
      />
    );
  }

  if (target.kind === 'empty') {
    return emptyState ?? <RemoteControlChatViewEmpty />;
  }

  return <RemoteControlChatViewEmpty />;
}

function RemoteControlChatViewEmpty(): ReactNode {
  return (
    <Surface
      as="section"
      variant="workspace-panel"
      className="relative flex min-w-0 flex-1 overflow-hidden"
    >
      <div className="relative flex h-full w-full items-center justify-center p-6">
        <Surface variant="subtle">
          <div className="px-4 py-3 text-s fg-secondary">
            Select a worktree to start chatting
          </div>
        </Surface>
      </div>
    </Surface>
  );
}

interface RemoteControlWorktreeChatViewProps {
  failureRetrySupported?: boolean;
  sessionId: string;
  state: RemoteControlSessionShellState;
  target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  transcriptPending?: boolean;
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  effectiveChatId?: string;
  chatIdIsBound?: boolean;
  shellSelectedChat?: { worktreeLocalId: string; chatId: string };
  onSelectedChatIdChange?: ChatSelectionChangeHandler;
  hideChatTabBar?: boolean;
  onRegisterCreateChat?: (create: (() => void) | null) => void;
  onOpenCode?: (selection: RemoteControlCodeViewerSelection) => void;
  composerNotice?: (chatId: string) => ReactNode;
  onRetargetCreditRecovery?: (commandId: string, chatId: string) => void;
  renderLatestTurnAction?: (
    chatId: string,
    context: { readonly disabled: boolean },
  ) => ReactNode;
  transcriptEpochByChat?: Readonly<Record<string, number>>;
  snapshotMessagesAuthoritativeByChat?: Readonly<Record<string, boolean>>;
  sharedChatIds?: readonly string[];
  viewOnlySharedChatIds?: readonly string[];
  olderFormatChatIds?: readonly string[];
  accessLostSharedChatContainers?: Readonly<Record<string, string | null>>;
}

function pickerBase(base: PluginsPickerSaveBase | undefined): {
  basedOnChatPlugins?: RemoteControlPluginSaveBase;
} {
  return base === undefined
    ? {}
    : {
        basedOnChatPlugins: {
          pluginSelections: base.selections,
          ...(base.deferredToolsAllowed === undefined
            ? {}
            : { deferredToolsAllowed: base.deferredToolsAllowed }),
        },
      };
}

function withPickerRefusal(save: Promise<void>): Promise<void> {
  return save.catch((error: unknown) => {
    throw error instanceof RemoteControlPluginSaveRefusedError
      ? new PluginsPickerSaveRefusedError(error.message)
      : error;
  });
}

function RemoteControlWorktreeChatView({
  failureRetrySupported = false,
  sessionId,
  state,
  target,
  visibleStatus,
  commandsDisabled,
  transcriptPending = false,
  onSendCommand,
  effectiveChatId: shellEffectiveChatId,
  chatIdIsBound = false,
  shellSelectedChat,
  onSelectedChatIdChange,
  hideChatTabBar = false,
  onRegisterCreateChat,
  onOpenCode,
  composerNotice,
  onRetargetCreditRecovery,
  renderLatestTurnAction,
  transcriptEpochByChat,
  snapshotMessagesAuthoritativeByChat,
  sharedChatIds,
  viewOnlySharedChatIds,
  olderFormatChatIds,
  accessLostSharedChatContainers,
}: RemoteControlWorktreeChatViewProps): ReactNode {
  const { workspaceLocalId, worktreeLocalId } = target;
  const draftKeyOf = useChatDraftKey();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const webCoreRef = useRef(webCore);
  useLayoutEffect(() => {
    webCoreRef.current = webCore;
  }, [webCore]);
  const targetCapabilities = useWorkspaceCapabilities(workspaceLocalId);
  const deleteWatcher = useRemoteControlWatcherDeletion({
    sessionId,
    enabled:
      targetCapabilities.chatWatchers === true &&
      !commandsDisabled &&
      visibleStatus === 'active',
    state,
    onSendCommand,
  });
  const canUsePlanMode =
    targetCapabilities.workspaceCreation === 'remote-clone' ||
    targetCapabilities.workspaceCreation === 'full';
  const pipelineRunHost = useWebPipelineRunReceiptHost({
    state,
    workspaceLocalId,
    worktreeLocalId,
    capabilities: targetCapabilities,
    commandsDisabled,
    onSendCommand,
  });
  const currentWorkspaceLocalIdRef = useRef(workspaceLocalId);
  const currentWorktreeLocalIdRef = useRef(worktreeLocalId);
  useLayoutEffect(() => {
    currentWorkspaceLocalIdRef.current = workspaceLocalId;
    currentWorktreeLocalIdRef.current = worktreeLocalId;
  }, [workspaceLocalId, worktreeLocalId]);

  const summaries = useMemo(
    () => selectWorktreeChatSummaries(state, worktreeLocalId),
    [state, worktreeLocalId],
  );

  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const noteWorktreeChatCreated = useOnboardingTipsStore(
    (state) => state.noteWorktreeChatCreated,
  );

  const [pendingNewChats, setPendingNewChats] = useState<
    Array<{
      chatId: string;
      worktreeLocalId: string;
      createdAt: string;
      startedAsNew?: boolean;
    }>
  >([]);
  const [firstSends, setFirstSends] = useState<
    Record<string, FirstChatSend | undefined>
  >({});
  const pendingNewChatPredecessorsRef = useRef(
    new Map<string, string | undefined>(),
  );
  const removePendingNewChatPredecessor = (
    chatId: string,
    fallbackPredecessor?: string,
  ): string | undefined => {
    const predecessor = pendingNewChatPredecessorsRef.current.has(chatId)
      ? pendingNewChatPredecessorsRef.current.get(chatId)
      : fallbackPredecessor;
    pendingNewChatPredecessorsRef.current.delete(chatId);
    for (const [
      pendingChatId,
      pendingPredecessor,
    ] of pendingNewChatPredecessorsRef.current) {
      if (pendingPredecessor === chatId) {
        pendingNewChatPredecessorsRef.current.set(pendingChatId, predecessor);
      }
    }
    return predecessor;
  };
  const livePendingNewChats = useMemo(
    () =>
      pendingNewChats.filter(
        (pending) =>
          pending.worktreeLocalId === worktreeLocalId &&
          !summaries.some((summary) => summary.chatId === pending.chatId),
      ),
    [pendingNewChats, summaries, worktreeLocalId],
  );
  useEffect(() => {
    if (livePendingNewChats.length === pendingNewChats.length) return;
    const livePendingChatIds = new Set(
      livePendingNewChats.map((pending) => pending.chatId),
    );
    for (const pending of pendingNewChats) {
      if (!livePendingChatIds.has(pending.chatId)) {
        pendingNewChatPredecessorsRef.current.delete(pending.chatId);
      }
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingNewChats(livePendingNewChats);
  }, [livePendingNewChats, pendingNewChats]);

  const [closedChats, setClosedChats] = useState<
    { chatId: string; worktreeLocalId: string }[]
  >([]);
  const liveClosedChats = closedChats.filter(
    (c) =>
      c.worktreeLocalId !== worktreeLocalId ||
      summaries.some((s) => s.chatId === c.chatId),
  );
  if (liveClosedChats.length !== closedChats.length) {
    setClosedChats(liveClosedChats);
  }

  useEffect(() => {
    if (closedChats.length === 0) return;
    const timers = closedChats.map((entry) =>
      setTimeout(() => {
        setClosedChats((prev) =>
          prev.filter(
            (c) =>
              !(
                c.chatId === entry.chatId &&
                c.worktreeLocalId === entry.worktreeLocalId
              ),
          ),
        );
      }, 6000),
    );
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [closedChats]);

  const tabSummaries = useMemo<RemoteControlChatSummaryEntity[]>(() => {
    const closedIds = new Set(
      closedChats
        .filter((c) => c.worktreeLocalId === worktreeLocalId)
        .map((c) => c.chatId),
    );
    const visible =
      closedIds.size > 0
        ? summaries.filter((s) => !closedIds.has(s.chatId))
        : summaries;
    const visibleIds = new Set(visible.map((summary) => summary.chatId));
    const optimistic = livePendingNewChats
      .filter((pending) => !visibleIds.has(pending.chatId))
      .map<RemoteControlChatSummaryEntity>((pending) => ({
        localId: pending.chatId,
        chatId: pending.chatId,
        scope: 'worktree',
        workspaceLocalId,
        worktreeLocalId,
        title: 'New chat',
        createdAt: pending.createdAt,
        active: pending.chatId === selectedChatId,
      }));
    return [...visible, ...optimistic];
  }, [
    summaries,
    closedChats,
    livePendingNewChats,
    selectedChatId,
    workspaceLocalId,
    worktreeLocalId,
  ]);
  const tabSummariesRef = useRef(tabSummaries);
  useLayoutEffect(() => {
    tabSummariesRef.current = tabSummaries;
  }, [tabSummaries]);

  const isPhoneLayout = useIsPhone();
  const chatListStatus = selectWorktreeChatListStatus(
    state,
    workspaceLocalId,
    worktreeLocalId,
  );
  const chatListPending =
    chatListStatus !== 'ready' && tabSummaries.length === 0;
  const showChatTabBar =
    !chatListPending && (!isPhoneLayout || tabSummaries.length > 1);

  if (tabSummaries.length > 0) {
    if (selectedChatId === null) {
      const persistedChatId = readPersistedRemoteControlChatId(
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
      );
      const restored = persistedChatId
        ? tabSummaries.find((s) => s.chatId === persistedChatId)
        : undefined;
      const active =
        restored ??
        tabSummaries.find((s) => s.active === true) ??
        tabSummaries[0];
      setSelectedChatId(active.chatId);
    } else if (!tabSummaries.some((s) => s.chatId === selectedChatId)) {
      setSelectedChatId(tabSummaries[0].chatId);
    }
  } else if (selectedChatId !== null) {
    setSelectedChatId(null);
  }

  if (
    shellSelectedChat !== undefined &&
    shellSelectedChat.worktreeLocalId === worktreeLocalId &&
    shellSelectedChat.chatId !== selectedChatId &&
    tabSummaries.some((s) => s.chatId === shellSelectedChat.chatId)
  ) {
    writePersistedRemoteControlChatId(
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
      shellSelectedChat.chatId,
    );
    setSelectedChatId(shellSelectedChat.chatId);
  }

  const derivedChatId =
    shellEffectiveChatId ??
    selectedChatId ??
    summaries.find((summary) => summary.active === true)?.chatId ??
    summaries[0]?.chatId ??
    state.chatMessages.find(
      (message) =>
        message.scope === 'worktree' &&
        message.worktreeLocalId === worktreeLocalId,
    )?.localChatId;

  const effectiveChatId =
    chatIdIsBound ||
    derivedChatId === undefined ||
    tabSummaries.length === 0 ||
    tabSummaries.some((summary) => summary.chatId === derivedChatId)
      ? derivedChatId
      : tabSummaries[0]?.chatId;
  const effectiveChatIdRef = useRef<string | undefined>(effectiveChatId);
  useEffect(() => {
    effectiveChatIdRef.current = effectiveChatId;
  }, [effectiveChatId]);

  const handleSelectChatTab = (chatId: string | null): void => {
    effectiveChatIdRef.current = chatId ?? undefined;
    if (chatId) {
      writePersistedRemoteControlChatId(
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
        chatId,
      );
    }
    const pending = pendingFirstSendsRef.current.get(
      provisionalWorktreeChatId(worktreeLocalId),
    );
    if (pending && chatId) pending.selectedChatId = chatId;
    setSelectedChatId(chatId);
    onSelectedChatIdChange?.(chatId ?? undefined);
  };

  const [resumeRecoveryDraftChats, setResumeRecoveryDraftChats] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const resumeRecoveryDraftKey = (chatId: string): string =>
    JSON.stringify([
      'resume-recovery',
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
      draftKeyOf(chatId),
    ]);
  const handleCreateNewChat = (): void => createNewChat();
  const createNewChat = (recovery?: {
    text: string;
    model?: string;
    pluginSelections?: RemoteControlChatTabPluginSelections;
  }): void => {
    const previousChatId = effectiveChatId;
    const commandChatId = crypto.randomUUID();
    const newChatId = isCloudLocalId(workspaceLocalId)
      ? `${CLOUD_ID_PREFIX}${commandChatId}`
      : commandChatId;
    if (recovery !== undefined) {
      setResumeRecoveryDraftChats((current) => new Set(current).add(newChatId));
      carriedComposerDrafts.set(resumeRecoveryDraftKey(newChatId), {
        text: recovery.text,
        fileReferences: [],
      });
    }
    pendingNewChatPredecessorsRef.current.set(newChatId, previousChatId);
    const pending = pendingFirstSendsRef.current.get(
      provisionalWorktreeChatId(worktreeLocalId),
    );
    if (pending) pending.selectedChatId = newChatId;
    setPendingNewChats((current) => [
      ...current,
      {
        chatId: newChatId,
        worktreeLocalId,
        createdAt: new Date().toISOString(),
        startedAsNew: true,
      },
    ]);
    effectiveChatIdRef.current = newChatId;
    setSelectedChatId(newChatId);
    onSelectedChatIdChange?.(newChatId);
    writePersistedRemoteControlChatId(
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
      newChatId,
    );
    const creation = fireComposerSetter(
      buildRemoteControlChatCreateTabCommand({
        workspaceLocalId,
        worktreeLocalId,
        chatId: commandChatId,
        ...(recovery === undefined
          ? {}
          : {
              model: recovery.model,
              providerType: 'antigravity' as const,
              pluginSelections: recovery.pluginSelections,
            }),
        ...(previousChatId === undefined
          ? {}
          : { creditRecoveryChatId: previousChatId }),
      }),
      (result) => {
        setResumeRecoveryDraftChats((current) => {
          const next = new Set(current);
          next.delete(newChatId);
          return next;
        });
        carriedComposerDrafts.delete(resumeRecoveryDraftKey(newChatId));
        const targetIsCurrent =
          currentWorkspaceLocalIdRef.current === workspaceLocalId &&
          currentWorktreeLocalIdRef.current === worktreeLocalId;
        const predecessorChatId = removePendingNewChatPredecessor(newChatId);
        const visibleTabs = targetIsCurrent
          ? tabSummariesRef.current.filter(
              (summary) => summary.chatId !== newChatId,
            )
          : [];
        const rollbackChatId = visibleTabs.some(
          (summary) => summary.chatId === predecessorChatId,
        )
          ? predecessorChatId
          : visibleTabs[0]?.chatId;
        if (
          targetIsCurrent &&
          rollbackChatId !== undefined &&
          result !== undefined
        ) {
          onRetargetCreditRecovery?.(result.commandId, rollbackChatId);
        }
        setPendingNewChats((current) =>
          current.filter(
            (pending) =>
              pending.chatId !== newChatId ||
              pending.worktreeLocalId !== worktreeLocalId,
          ),
        );
        if (!targetIsCurrent || effectiveChatIdRef.current !== newChatId)
          return;
        effectiveChatIdRef.current = rollbackChatId;
        setSelectedChatId(rollbackChatId ?? null);
        onSelectedChatIdChange?.(rollbackChatId, { automatic: true });
        if (rollbackChatId) {
          writePersistedRemoteControlChatId(
            sessionId,
            workspaceLocalId,
            worktreeLocalId,
            rollbackChatId,
          );
        }
      },
    );
    if (!isCloudLocalId(workspaceLocalId))
      noteWorktreeChatCreated(
        { chatId: newChatId, workspaceLocalId, worktreeLocalId },
        creation,
      );
  };

  const archiveTargetRef = useRef<ArchiveScheduleCheckTarget>({
    sessionId,
    workspaceLocalId,
    worktreeLocalId,
  });
  useEffect(() => {
    archiveTargetRef.current = { sessionId, workspaceLocalId, worktreeLocalId };
  }, [sessionId, workspaceLocalId, worktreeLocalId]);
  const readArchiveTarget = useCallback(
    (): ArchiveScheduleCheckTarget => archiveTargetRef.current,
    [],
  );
  const archiveCheck = useArchiveScheduleCheck(
    readArchiveTarget,
    JSON.stringify([sessionId, workspaceLocalId, worktreeLocalId]),
  );
  const closeSelectionRef = useRef({ tabSummaries, selectedChatId });
  useEffect(() => {
    closeSelectionRef.current = { tabSummaries, selectedChatId };
  }, [tabSummaries, selectedChatId]);
  const handleCloseChat = (chatId: string): void => {
    archiveCheck.checkArchive([chatId], () => closeChatNow(chatId));
  };
  const closeChatNow = (chatId: string): void => {
    const { tabSummaries: visible, selectedChatId: selected } =
      closeSelectionRef.current;
    const index = visible.findIndex((summary) => summary.chatId === chatId);
    const neighbor =
      index === -1 ? null : (visible[index - 1] ?? visible[index + 1] ?? null);
    const nextChatId = neighbor?.chatId ?? null;
    closeSelectionRef.current = {
      tabSummaries: visible.filter((summary) => summary.chatId !== chatId),
      selectedChatId: selected === chatId ? nextChatId : selected,
    };
    removePendingNewChatPredecessor(chatId, nextChatId ?? undefined);
    setPendingNewChats((current) =>
      current.filter(
        (pending) =>
          pending.chatId !== chatId ||
          pending.worktreeLocalId !== worktreeLocalId,
      ),
    );
    if (selected === chatId) {
      const pending = pendingFirstSendsRef.current.get(
        provisionalWorktreeChatId(worktreeLocalId),
      );
      if (pending && nextChatId) pending.selectedChatId = nextChatId;
      if (nextChatId) {
        writePersistedRemoteControlChatId(
          sessionId,
          workspaceLocalId,
          worktreeLocalId,
          nextChatId,
        );
      }
      setSelectedChatId(nextChatId);
      onSelectedChatIdChange?.(nextChatId ?? undefined, { automatic: true });
    }
    setClosedChats((prev) =>
      prev.some(
        (c) => c.chatId === chatId && c.worktreeLocalId === worktreeLocalId,
      )
        ? prev
        : [...prev, { chatId, worktreeLocalId }],
    );
    void fireComposerSetter(
      buildRemoteControlChatCloseTabCommand({
        workspaceLocalId,
        worktreeLocalId,
        chatId,
      }),
    );
  };

  const snapshotViewMessages = useMemo(
    () => selectChatMessagesByChatId(state.chatMessages, effectiveChatId),
    [state.chatMessages, effectiveChatId],
  );
  const snapshotMessages = useMemo(
    () => snapshotChatMessages(snapshotViewMessages),
    [snapshotViewMessages],
  );

  const resumeFailedUserIndex = useMemo(
    () =>
      resumeFailureUserIndex(snapshotMessages, (message) =>
        (message.parts ?? []).map((part) =>
          part.data !== null &&
          typeof part.data === 'object' &&
          'sessionResumeFailure' in part.data
            ? part.data.sessionResumeFailure
            : undefined,
        ),
      ),
    [snapshotMessages],
  );
  const resumeFailedMessage =
    resumeFailedUserIndex === undefined
      ? undefined
      : snapshotMessages[resumeFailedUserIndex];

  const provisionalChatId = provisionalWorktreeChatId(worktreeLocalId);
  const provisionalDraftKey = draftKeyOf(provisionalChatId);
  const activeChatId = effectiveChatId ?? provisionalChatId;
  const startedAsNewChat = livePendingNewChats.some(
    (pending) =>
      pending.chatId === effectiveChatId && pending.startedAsNew === true,
  );
  const cloudBackgroundTasks = useCloudChatBackgroundTasks(activeChatId);
  const cloudTaskStops = useCloudChatTaskStops(
    { projectId: workspaceLocalId, worktreeId: worktreeLocalId },
    activeChatId,
  );
  const transcriptReads = useRemoteControlTranscriptReads();
  const cloudDelegatePages =
    targetCapabilities.delegationTranscriptReads === true;
  const transcriptReadHost = useMemo<TranscriptReadHost | null>(() => {
    if (!workspaceLocalId || !worktreeLocalId || !effectiveChatId) return null;
    if (workspaceLocalId.startsWith(CLOUD_ID_PREFIX))
      return cloudDelegatePages
        ? {
            source: {
              scope: {
                workspaceId: workspaceLocalId,
                worktreeId: worktreeLocalId,
                chatId: effectiveChatId,
              },
            },
            renderRows: renderRemoteControlDelegationChildRows,
            renderBlock: renderRemoteControlDelegationChildBlock,
            v2Available: false,
            epoch: 0,
          }
        : null;
    if (!transcriptReads.available) return null;
    return {
      source: {
        scope: {
          workspaceId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          chatId: effectiveChatId,
        },
      },
      renderRows: renderRemoteControlDelegationChildRows,
      renderBlock: renderRemoteControlDelegationChildBlock,
      v2Available: transcriptReads.v2Available,
      epoch: transcriptReads.epoch,
    };
  }, [
    cloudDelegatePages,
    transcriptReads.available,
    transcriptReads.v2Available,
    transcriptReads.epoch,
    workspaceLocalId,
    worktreeLocalId,
    effectiveChatId,
  ]);
  const sharedChat = sharedChatIds?.includes(activeChatId) === true;
  const olderFormatChat = olderFormatChatIds?.includes(activeChatId) === true;
  const promptingEnabled =
    viewOnlySharedChatIds?.includes(activeChatId) !== true && !olderFormatChat;
  const lostShareId = accessLostSharedChatContainers?.[activeChatId];
  const accessLost = lostShareId !== undefined;

  const composerPlanMode = useChatStore(
    (s) => s.threads[activeChatId]?.planMode,
  );
  const composerThinkingLevel = useChatStore(
    (s) => s.threads[activeChatId]?.thinkingLevel,
  );
  const setThinkingLevel = useChatStore((s) => s.setThinkingLevel);
  const composerProposalMode = useChatStore(
    (s) => s.threads[activeChatId]?.proposalMode,
  );

  const { loading: historyLoading } = useChatHistory({
    sessionId,
    chatId: effectiveChatId ?? null,
    scope: 'worktree',
    workspaceLocalId,
    worktreeLocalId,
    hasCachedMessages: snapshotViewMessages.length > 0,
    commandsDisabled,
    send: onSendCommand,
  });

  const activeSummary = useMemo(
    () => summaries.find((s) => s.chatId === effectiveChatId),
    [summaries, effectiveChatId],
  );
  const chatUnknown = activeSummary === undefined && chatListStatus !== 'ready';
  const retryChatList = useCallback((): void => {
    const request = { workspaceLocalId, worktreeLocalId };
    void onSendCommand({
      type: 'portal.state.request',
      target: request,
      payload: { scope: 'worktree', target: request },
    }).catch(() => undefined);
  }, [onSendCommand, workspaceLocalId, worktreeLocalId]);
  const pluginsUnread = activeSummary?.pluginSelectionsUnread === true;
  const unreadPluginSelections = useMemo(
    () => (pluginsUnread ? { onRetry: retryChatList } : undefined),
    [pluginsUnread, retryChatList],
  );
  const isCloudChat = workspaceLocalId.startsWith(CLOUD_ID_PREFIX);
  const awaitingFirstCloudChat =
    isCloudChat &&
    activeSummary === undefined &&
    state.worktrees.some(
      (worktree) =>
        worktree.localId === worktreeLocalId &&
        worktree.setupPhase === 'git-pending',
    );
  const heldFirstMessageRow = state.worktrees.find(
    (worktree) => worktree.localId === worktreeLocalId,
  );
  const heldFirstMessage = heldFirstMessageRow?.cloudFirstMessage;
  const [withdrawingFirstMessage, setWithdrawingFirstMessage] = useState<
    string | null
  >(null);
  const [restoredFirstMessage, setRestoredFirstMessage] = useState<{
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
    readonly chatId: string;
    readonly nonce: number;
    readonly text: string;
  } | null>(null);
  const firstMessageChatId =
    heldFirstMessage === undefined
      ? null
      : `${CLOUD_ID_PREFIX}${heldFirstMessage.chatId}`;
  const firstSend =
    provisionalDraftKey in firstSends
      ? firstSends[provisionalDraftKey]
      : firstChatSendOf(provisionalDraftKey);
  useEffect(() => {
    saveFirstChatSend(provisionalDraftKey, firstSend);
  }, [firstSend, provisionalDraftKey]);
  const unansweredFirstChatId =
    firstSend?.answered === true ? undefined : firstSend?.chatId;
  if (firstSend !== undefined) {
    if (firstSend.listed !== true) {
      if (summaries.some((summary) => summary.chatId === firstSend.chatId))
        setFirstSends((current) => ({
          ...current,
          [provisionalDraftKey]: { ...firstSend, listed: true },
        }));
    } else if (firstSend.answered === true && effectiveChatId === undefined) {
      setFirstSends((current) => ({
        ...current,
        [provisionalDraftKey]: undefined,
      }));
    }
  }
  const isComposersOwnChat = (chatId: string): boolean => {
    if (startedAsNewChat) return false;
    if (firstSend !== undefined)
      return (
        firstSend.chatId === chatId ||
        (firstSend.answered !== true &&
          snapshotViewMessages.some(
            (message) => message.localMessageId === firstSend.userMessageId,
          ))
      );
    if (firstMessageChatId !== null) return firstMessageChatId === chatId;
    if (chatHasConversation(activeSummary, snapshotViewMessages.length))
      return false;
    return (
      !isCloudChat ||
      (!transcriptPending &&
        activeSummary?.cloudTitleIsPlaceholder === true &&
        activeSummary.usage === undefined)
    );
  };
  const continuesProvisionalChat =
    effectiveChatId !== undefined && isComposersOwnChat(effectiveChatId);
  const [composerChatId, setComposerChatId] = useState(activeChatId);
  const composerMovesToChat =
    composerChatId === provisionalChatId &&
    activeChatId !== provisionalChatId &&
    continuesProvisionalChat;
  if (composerChatId !== activeChatId) setComposerChatId(activeChatId);
  const firstMessageWaiting =
    heldFirstMessage !== undefined &&
    (heldFirstMessage.status === 'held' ||
      heldFirstMessage.status === 'sending');
  const showsFirstMessage =
    activeChatId === provisionalChatId || activeChatId === firstMessageChatId;
  const heldFirstMessageText =
    firstMessageWaiting &&
    showsFirstMessage &&
    heldFirstMessage?.text != null &&
    withdrawingFirstMessage !== heldFirstMessage.chatId
      ? heldFirstMessage.text
      : null;
  const heldFirstMessageEntry = useMemo(
    (): RemoteControlQueuedMessage | null =>
      heldFirstMessageText === null || firstMessageChatId === null
        ? null
        : {
            id: `cloud-first-message:${firstMessageChatId}`,
            text: heldFirstMessageText,
            origin: 'portal',
            promptSource: 'human',
            enqueuedAtMs: 0,
            delivering: true,
            editLocked: true,
          },
    [firstMessageChatId, heldFirstMessageText],
  );
  const notSentFirstMessage =
    heldFirstMessage !== undefined &&
    heldFirstMessage.text !== null &&
    (heldFirstMessage.status === 'withdrawn' ||
      (heldFirstMessage.status === 'failed' &&
        heldFirstMessage.error !== null)) &&
    withdrawingFirstMessage !== heldFirstMessage.chatId &&
    showsFirstMessage
      ? {
          text: heldFirstMessage.text,
          ...(heldFirstMessage.status === 'withdrawn'
            ? {
                title: 'Message not sent.',
                message: WITHDRAWN_FIRST_MESSAGE,
              }
            : {
                title: undefined,
                message: heldFirstMessage.error?.message ?? '',
              }),
        }
      : null;
  const withdrawFirstMessage = async (
    mode: 'stop' | 'dismiss' = 'stop',
  ): Promise<void> => {
    if (heldFirstMessage === undefined || firstMessageChatId === null) return;
    const { chatId } = heldFirstMessage;
    setWithdrawingFirstMessage(chatId);
    try {
      const result = await onSendCommand(
        buildRemoteControlFirstMessageWithdrawCommand({
          workspaceLocalId,
          worktreeLocalId,
          chatId: firstMessageChatId,
          mode,
        }),
      );
      if (result.ok === false || result.error !== undefined)
        throw new Error(result.error ?? 'Could not stop the first message.');
    } finally {
      setWithdrawingFirstMessage(null);
    }
  };
  const editFirstMessage = (text: string): void => {
    if (heldFirstMessage === undefined) return;
    setRestoredFirstMessage({
      workspaceLocalId,
      worktreeLocalId,
      chatId: heldFirstMessage.chatId,
      nonce: Date.now(),
      text,
    });
  };
  const restoresFirstMessage =
    restoredFirstMessage !== null &&
    restoredFirstMessage.workspaceLocalId === workspaceLocalId &&
    restoredFirstMessage.worktreeLocalId === worktreeLocalId &&
    restoredFirstMessage.chatId === heldFirstMessage?.chatId &&
    showsFirstMessage
      ? restoredFirstMessage
      : null;
  const firstMessageBlocksSend =
    (firstMessageWaiting || withdrawingFirstMessage !== null) &&
    showsFirstMessage;
  const availableModels =
    activeSummary?.availableModels ??
    (awaitingFirstCloudChat ? state.availableModels : undefined);
  const providerAvailability =
    activeSummary?.providerAvailability ??
    (awaitingFirstCloudChat ? state.providerAvailability : undefined);

  const activeWorkspace = useMemo(
    () => state.workspaces.find((w) => w.localId === workspaceLocalId),
    [state.workspaces, workspaceLocalId],
  );
  const childRepos: DirectoryPickerOption[] = useMemo(
    () =>
      (activeWorkspace?.repos ?? []).map((repo) => ({
        id: repo.id,
        name: repo.name,
      })),
    [activeWorkspace],
  );
  const isMultiRepo =
    !isCloudChat &&
    activeWorkspace?.type === 'multi-repo' &&
    childRepos.length > 0;
  const activeWorktree = useMemo(
    () => state.worktrees.find((w) => w.localId === worktreeLocalId),
    [state.worktrees, worktreeLocalId],
  );
  const activeWorktreeSetupPhase = activeWorktree?.setupPhase;
  const activeWorktreeCreatedAt = activeWorktree?.createdAt;
  const activeWorktreeSetup = useMemo(
    () => ({
      ...(activeWorktreeSetupPhase === undefined
        ? {}
        : { phase: activeWorktreeSetupPhase }),
      ...(activeWorktreeCreatedAt === undefined
        ? {}
        : { createdAt: activeWorktreeCreatedAt }),
    }),
    [activeWorktreeSetupPhase, activeWorktreeCreatedAt],
  );
  const worktreeTipContext = useMemo<OnboardingTipContext>(() => {
    const label =
      activeWorktree?.label === NEW_WORKTREE_DISPLAY_NAME
        ? undefined
        : activeWorktree?.label;
    const worktreeName = label ?? activeWorktree?.branch;
    return {
      ...(activeWorkspace ? { projectName: activeWorkspace.name } : {}),
      ...(worktreeName ? { worktreeName } : {}),
    };
  }, [activeWorkspace, activeWorktree]);

  const hasStartedSession =
    (activeSummary?.chatTurnGroups?.length ?? 0) > 0 ||
    snapshotViewMessages.length > 0;

  const [repoOverride, setRepoOverride] = useState<{
    chatId: string;
    repoId: string | undefined;
  } | null>(null);
  if (composerMovesToChat && repoOverride?.chatId === provisionalChatId)
    setRepoOverride({ ...repoOverride, chatId: activeChatId });
  const repoOverrideActive = repoOverride?.chatId === activeChatId;
  const effectiveSelectedRepoId = repoOverrideActive
    ? repoOverride.repoId
    : activeSummary?.selectedRepoId;
  const wireSelectedRepoId = resolveSendRepoId({
    overrideActive: repoOverrideActive,
    overrideRepoId: repoOverride?.repoId,
    projectedRepoId: activeSummary?.selectedRepoId,
  });

  const [modelOverride, setModelOverride] = useState<{
    chatId: string;
    model: string;
    selectionToken: symbol;
    executionHarness?: AgentExecutionHarness;
    commandId?: string;
  } | null>(null);
  const modelOverrideMetadata = resolveModelSelectionMetadata({
    catalog: availableModels,
    selection: modelOverride?.model,
    executionHarness: modelOverride?.executionHarness,
  });
  const modelOverrideOption = modelOverrideMetadata.metadataRow;
  const activeChatFollowsProvisional =
    isCloudChat &&
    !livePendingNewChats.some((pending) => pending.chatId === activeChatId) &&
    (activeChatId === provisionalChatId ||
      (summaries.length === 1 && summaries[0].chatId === activeChatId));
  const modelOverrideApplies =
    modelOverride?.chatId === activeChatId ||
    (modelOverride?.chatId === provisionalChatId &&
      activeChatFollowsProvisional);
  const modelOverrideHarness = resolveModelOptionProviderType(
    modelOverrideOption,
    undefined,
    modelOverride?.executionHarness,
  );
  if (
    modelOverride &&
    (!modelOverrideApplies ||
      (isSameModelSelection(activeSummary?.model, modelOverride.model) &&
        (modelOverride.executionHarness === undefined ||
          activeSummary?.executionHarness ===
            modelOverride.executionHarness)) ||
      (availableModels !== undefined && modelOverrideOption === undefined) ||
      (activeSummary?.modelHarnessLocked !== false &&
        activeSummary?.executionHarness !== undefined &&
        modelOverrideHarness !== undefined &&
        modelOverrideHarness !== activeSummary.executionHarness) ||
      (modelOverride.commandId !== undefined &&
        state.failedCommandErrors[modelOverride.commandId] !== undefined))
  ) {
    setModelOverride(null);
  }
  const effectiveModel =
    modelOverride && modelOverrideApplies
      ? modelOverride.model
      : activeSummary?.model;
  const effectiveHarness =
    modelOverride?.chatId === activeChatId
      ? (modelOverride.executionHarness ?? activeSummary?.executionHarness)
      : activeSummary?.executionHarness;
  const [modelModeOverride, setModelModeOverride] = useState<{
    chatId: string;
    mode: 'auto' | 'manual';
    selectionToken?: symbol;
    commandId?: string;
  } | null>(null);
  const projectedModelMode = activeSummary?.modelSelectionMode ?? 'manual';
  const modelModeOverrideApplies =
    modelModeOverride?.chatId === activeChatId ||
    (modelModeOverride?.chatId === provisionalChatId &&
      activeChatFollowsProvisional);
  if (
    modelModeOverride &&
    (!modelModeOverrideApplies ||
      projectedModelMode === modelModeOverride.mode ||
      (modelModeOverride.commandId !== undefined &&
        state.failedCommandErrors[modelModeOverride.commandId] !== undefined))
  ) {
    setModelModeOverride(null);
  }
  const effectiveModelMode =
    modelModeOverride && modelModeOverrideApplies
      ? modelModeOverride.mode
      : projectedModelMode;
  const effectiveModelMetadata = resolveModelSelectionMetadata({
    catalog: availableModels,
    selection: effectiveModel,
    executionHarness: effectiveHarness,
    providerHint: activeSummary?.providerType,
  });
  const effectiveModelOption = effectiveModelMetadata.metadataRow;
  const mcpSignInWorkspaceId =
    cloudCapabilityCatalogWorkspaceId(workspaceLocalId);
  const mcpSignIn = useMcpSignInOnAdd({
    enabled: isCloudChat && !sharedChat && !commandsDisabled,
    scope: sessionId,
    ...(mcpSignInWorkspaceId === undefined
      ? {}
      : { workspaceId: mcpSignInWorkspaceId }),
  });
  const fastModeSupported = isCloudChat
    ? activeSummary !== undefined &&
      effectiveModelOption?.supportsFastMode === true
    : undefined;
  const activeProviderType = isCloudChat
    ? undefined
    : resolveModelOptionProviderType(
        effectiveModelOption,
        activeSummary?.providerType === 'claude' ||
          activeSummary?.providerType === 'codex'
          ? activeSummary.providerType
          : undefined,
        effectiveHarness,
      );
  const thinkingProviderHint =
    effectiveHarness ??
    effectiveModelOption?.harness ??
    effectiveModelOption?.provider ??
    activeProviderType;
  const effectiveThinkingLevels = effectiveModelMetadata.thinkingLevels;
  const [thinkingSettingOverrides, setThinkingSettingOverrides] = useState<{
    readonly [chatId: string]: RemoteControlChatThinkingSetting;
  }>({});
  const activeThinkingSettingOverride:
    | RemoteControlChatThinkingSetting
    | undefined = thinkingSettingOverrides[activeChatId];
  if (
    activeThinkingSettingOverride !== undefined &&
    (activeThinkingSettingOverride === 'default'
      ? activeSummary?.thinkingLevel === undefined
      : activeSummary?.thinkingLevel === activeThinkingSettingOverride)
  ) {
    setThinkingSettingOverrides((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([chatId]) => chatId !== activeChatId),
      ),
    );
  }
  const effectiveThinkingSetting: RemoteControlChatThinkingSetting =
    activeThinkingSettingOverride !== undefined
      ? activeThinkingSettingOverride
      : isCloudChat && activeSummary?.thinkingLevel === undefined
        ? 'default'
        : (composerThinkingLevel ?? 'off');
  const transmittedThinkingLevel =
    effectiveThinkingSetting === 'default' ||
    effectiveThinkingLevels.length === 0
      ? undefined
      : clampComposerThinkingLevel(
          effectiveThinkingSetting,
          effectiveThinkingLevels,
        );
  const displayedThinkingLevel = clampComposerThinkingLevel(
    effectiveThinkingSetting === 'default' ? 'high' : effectiveThinkingSetting,
    effectiveThinkingLevels,
  );

  const [pluginOverride, setPluginOverride] = useState<{
    chatId: string;
    selections: RemoteControlChatTabPluginSelections;
    fingerprint: string;
    reported?: string;
  } | null>(null);
  const reportedPlugins = pluginSelectionsFingerprint(
    activeSummary?.pluginSelectionsDetail,
  );
  if (
    pluginOverride &&
    (pluginOverride.chatId !== activeChatId ||
      reportedPlugins === pluginOverride.fingerprint ||
      (pluginOverride.reported !== undefined &&
        activeSummary?.pluginSelectionsUnread !== true &&
        reportedPlugins !== pluginOverride.reported))
  ) {
    setPluginOverride(null);
  }
  const effectivePluginSelections =
    pluginOverride?.chatId === activeChatId
      ? pluginOverride.selections
      : activeSummary?.pluginSelectionsDetail;

  const pluginSelectionsUnavailable =
    activeSummary?.capabilityBundles?.unavailable;

  const [fastModeOverride, setFastModeOverride] = useState<{
    chatId: string;
    value: boolean;
    commandId?: string;
  } | null>(null);
  if (composerMovesToChat && fastModeOverride?.chatId === provisionalChatId) {
    setFastModeOverride({ ...fastModeOverride, chatId: activeChatId });
  } else if (
    fastModeOverride &&
    (fastModeOverride.chatId !== activeChatId ||
      projectionConfirmsFastMode(activeSummary, fastModeOverride.value) ||
      (fastModeOverride.commandId !== undefined &&
        state.failedCommandErrors[fastModeOverride.commandId] !== undefined))
  ) {
    setFastModeOverride(null);
  }
  const fastModeTouched = fastModeOverride?.chatId === activeChatId;
  const effectiveFastMode =
    fastModeSupported === false
      ? false
      : fastModeTouched
        ? fastModeOverride.value
        : (activeSummary?.fastMode ?? false);
  const effectiveSpeed: CodexSpeed | undefined =
    fastModeSupported === false
      ? undefined
      : fastModeTouched
        ? fastModeOverride.value
          ? 'fast'
          : 'standard'
        : activeSummary?.speed;

  const seedTabSettings = useChatStore((s) => s.seedTabSettings);
  const rollbackOptimisticSend = useChatStore((s) => s.rollbackOptimisticSend);
  const bindOptimisticSend = useChatStore((s) => s.bindOptimisticSend);
  const adoptThread = useChatStore((s) => s.adoptThread);
  const chatStoreApi = useChatStoreApi();
  const activeDraftKey = draftKeyOf(activeChatId);
  const chatSummariesRef = useRef(state.chatSummaries);
  useLayoutEffect(() => {
    chatSummariesRef.current = state.chatSummaries;
  }, [state.chatSummaries]);
  const firstSendReturnChatId = useCallback(
    ({ chatId, startedChatId }: PendingFirstSend): string | undefined =>
      chatId ??
      chatSummariesRef.current.find(
        (summary) => summary.chatId === startedChatId,
      )?.chatId,
    [],
  );
  const pendingFirstSendsRef = useRef(new Map<string, PendingFirstSend>());
  const failedCommandErrorsRef = useRef(state.failedCommandErrors);
  const failedCommandRefusalsRef = useRef(state.failedCommandRefusals);
  const [sendFailure, setSendFailure] = useState<SendFailure | null>(null);
  const acceptedSendsRef = useRef(
    new Map<
      string,
      {
        chatId: string;
        userMessageId: string;
        giveBack: () => void;
        optimisticLocalId?: string;
      }
    >(),
  );
  const showSendFailure = useCallback(
    (failure: SendFailure): void => {
      setSendFailure(failure);
    },
    [setSendFailure],
  );
  const failAcceptedSend = useCallback(
    (commandId: string, message: string): void => {
      const accepted = acceptedSendsRef.current.get(commandId);
      if (!accepted) return;
      acceptedSendsRef.current.delete(commandId);
      if (accepted.optimisticLocalId !== undefined) {
        rollbackOptimisticSend(accepted.chatId, {
          localId: accepted.optimisticLocalId,
        });
      }
      const shown =
        chatStoreApi.getState().threads[accepted.chatId]?.messages ?? [];
      if (
        !shown.some(
          (sent) =>
            sent.messageId === accepted.userMessageId &&
            !isOptimisticMessage(sent),
        )
      )
        accepted.giveBack();
      setSendFailure({
        chatId: accepted.chatId,
        message,
        authored: failedCommandRefusalsRef.current?.[commandId] !== undefined,
      });
    },
    [chatStoreApi, rollbackOptimisticSend, setSendFailure],
  );
  const [localQueuedMessages, setLocalQueuedMessages] = useState<
    Array<{ chatId: string; message: RemoteControlQueuedMessage }>
  >([]);
  const [pendingAdoptionTargets, setPendingAdoptionTargets] = useState<
    Record<string, string>
  >({});
  useEffect(() => {
    const sourceChatId = provisionalChatId;
    const pending = pendingFirstSendsRef.current.get(sourceChatId);
    if (pending) pending.selectedChatId = effectiveChatId ?? sourceChatId;
  }, [effectiveChatId, provisionalChatId]);
  useEffect(() => {
    const pendingFirstSends = pendingFirstSendsRef.current;
    return () => {
      for (const [sourceChatId, pending] of pendingFirstSends) {
        clearPendingFirstSendDeadline(pending);
        for (const buffered of pending.buffered.splice(0)) {
          discardBufferedFirstSend(
            buffered,
            sourceChatId,
            'interrupted',
            webCoreRef.current,
            firstSendReturnChatId(pending),
          );
        }
      }
      pendingFirstSends.clear();
    };
  }, [firstSendReturnChatId]);
  const rollbackPendingFirstSend = useCallback(
    (sourceChatId: string, expected?: PendingFirstSend): void => {
      const pending = pendingFirstSendsRef.current.get(sourceChatId);
      if (!pending || pending.adopting || (expected && pending !== expected)) {
        return;
      }
      clearPendingFirstSendDeadline(pending);
      if (pending.optimisticLocalId !== undefined) {
        rollbackOptimisticSend(sourceChatId, {
          localId: pending.optimisticLocalId,
        });
      }
      const bufferedIds = new Set(
        pending.buffered.map((buffered) => buffered.id),
      );
      const returnChatId = firstSendReturnChatId(pending);
      for (const buffered of pending.buffered.splice(0)) {
        discardBufferedFirstSend(
          buffered,
          sourceChatId,
          'interrupted',
          webCoreRef.current,
          returnChatId,
        );
      }
      setLocalQueuedMessages((current) =>
        current.filter((entry) => !bufferedIds.has(entry.message.id)),
      );
      pendingFirstSendsRef.current.delete(sourceChatId);
      setFirstSends((current) => ({
        ...current,
        [pending.draftKey]: undefined,
      }));
      setPendingAdoptionTargets((current) => {
        if (current[sourceChatId] === undefined) return current;
        const next = { ...current };
        delete next[sourceChatId];
        return next;
      });
    },
    [
      firstSendReturnChatId,
      rollbackOptimisticSend,
      setFirstSends,
      setLocalQueuedMessages,
    ],
  );
  useEffect(() => {
    for (const [sourceChatId, pending] of pendingFirstSendsRef.current)
      if (draftKeyOf(sourceChatId) !== pending.draftKey)
        rollbackPendingFirstSend(sourceChatId, pending);
  }, [draftKeyOf, rollbackPendingFirstSend]);
  const adoptPendingFirstSend = useCallback(
    async (
      sourceChatId: string,
      targetChatId: string,
      pending: PendingFirstSend,
    ): Promise<void> => {
      if (
        pending.adopting ||
        pendingFirstSendsRef.current.get(sourceChatId) !== pending
      ) {
        return;
      }
      pending.adopting = true;
      pending.chatId = targetChatId;
      setPendingAdoptionTargets((current) => ({
        ...current,
        [sourceChatId]: targetChatId,
      }));
      setFirstSends((current) => ({
        ...current,
        [pending.draftKey]: {
          ...current[pending.draftKey],
          userMessageId: pending.userMessageId,
          chatId: targetChatId,
          answered: true,
        },
      }));
      clearPendingFirstSendDeadline(pending);
      adoptThread(sourceChatId, targetChatId);
      const pendingTurnStillSelected =
        pending.selectedChatId === sourceChatId ||
        pending.selectedChatId === targetChatId;
      if (
        currentWorktreeLocalIdRef.current === pending.worktreeLocalId &&
        pendingTurnStillSelected
      ) {
        pending.selectedChatId = targetChatId;
        setPendingNewChats((current) => [
          ...current.filter(
            (entry) =>
              entry.worktreeLocalId !== pending.worktreeLocalId ||
              (entry.chatId !== sourceChatId && entry.chatId !== targetChatId),
          ),
          {
            chatId: targetChatId,
            worktreeLocalId: pending.worktreeLocalId,
            createdAt: new Date().toISOString(),
          },
        ]);
        setSelectedChatId((prev) =>
          prev === null || prev === sourceChatId ? targetChatId : prev,
        );
        onSelectedChatIdChange?.(targetChatId);
        writePersistedRemoteControlChatId(
          sessionId,
          pending.workspaceLocalId,
          pending.worktreeLocalId,
          targetChatId,
        );
      }
      const flushBuffered = async (): Promise<void> => {
        while (pending.buffered.length > 0) {
          const buffered = pending.buffered.shift();
          if (!buffered) continue;
          const payload = { ...buffered.payload, chatId: targetChatId };
          if (buffered.attachmentAttempt) {
            buffered.attachmentAttempt.key = rebindAttachmentSendIdentity(
              buffered.attachmentAttempt.key,
              [
                'code',
                pending.workspaceLocalId,
                pending.worktreeLocalId,
                targetChatId,
              ],
              buffered.attachmentAttempt.signature,
            );
          }
          const timing = cloudSubmissionTiming(buffered.payload);
          if (timing !== undefined) bindCloudSubmissionTiming(payload, timing);
          let hostOwnsRequestRow = false;
          try {
            const result = await onSendCommand({
              type: 'portal.chat.send',
              target: {
                workspaceLocalId: pending.workspaceLocalId,
                worktreeLocalId: pending.worktreeLocalId,
              },
              payload,
            });
            if (result.ok === false || result.error !== undefined) {
              throw sendResultError(result, 'Buffered portal send failed.');
            }
            hostOwnsRequestRow =
              result.result?.optimisticEchoOwnedByHost === true;
            if (buffered.attachmentAttempt)
              completeAttachmentSendIdentity(buffered.attachmentAttempt.key);
            if (!isCloudLocalId(pending.workspaceLocalId)) {
              const receiptId = result.result?.userMessageId;
              acceptedSendsRef.current.set(result.commandId, {
                chatId: targetChatId,
                userMessageId:
                  typeof receiptId === 'string'
                    ? receiptId
                    : buffered.userMessageId,
                giveBack: () => buffered.giveBack(targetChatId),
              });
              const refusal = failedCommandErrorsRef.current[result.commandId];
              if (refusal !== undefined)
                failAcceptedSend(result.commandId, refusal);
            }
            buffered.resolveDelivery?.();
          } catch (error) {
            buffered.rejectDelivery?.(
              new BufferedSendFailure(targetChatId, error),
            );
            if (!isCloudLocalId(pending.workspaceLocalId))
              showSendFailure({
                chatId: targetChatId,
                message: sendFailureMessage(error),
                authored: isAuthoredSendFailure(error),
              });
            setLocalQueuedMessages((current) =>
              current.filter((entry) => entry.message.id !== buffered.id),
            );
            continue;
          }
          if (timing === undefined || !hostOwnsRequestRow) {
            setLocalQueuedMessages((current) =>
              current.filter((entry) => entry.message.id !== buffered.id),
            );
          }
        }
      };
      await flushBuffered();
      if (pending.stopRequested) {
        try {
          await onSendCommand({
            type: 'portal.chat.cancel',
            target: {
              workspaceLocalId: pending.workspaceLocalId,
              worktreeLocalId: pending.worktreeLocalId,
            },
            payload: {
              projectId: pending.workspaceLocalId,
              worktreeId: pending.worktreeLocalId,
              chatId: targetChatId,
            },
          });
        } catch {}
      }
      await flushBuffered();
      pendingFirstSendsRef.current.delete(sourceChatId);
      setPendingAdoptionTargets((current) => {
        if (current[sourceChatId] === undefined) return current;
        const next = { ...current };
        delete next[sourceChatId];
        return next;
      });
    },
    [
      adoptThread,
      failAcceptedSend,
      onSelectedChatIdChange,
      onSendCommand,
      sessionId,
      setFirstSends,
      setLocalQueuedMessages,
      setPendingNewChats,
      setSelectedChatId,
      showSendFailure,
    ],
  );

  useEffect(() => {
    const sourceChatId = provisionalChatId;
    const pending = pendingFirstSendsRef.current.get(sourceChatId);
    if (!pending || pending.worktreeLocalId !== worktreeLocalId) return;
    const projectedMessage = state.chatMessages.find(
      (message) =>
        message.scope === 'worktree' &&
        message.worktreeLocalId === pending.worktreeLocalId &&
        message.localMessageId === pending.userMessageId,
    );
    if (!projectedMessage) return;
    void adoptPendingFirstSend(
      sourceChatId,
      projectedMessage.localChatId,
      pending,
    );
  }, [
    adoptPendingFirstSend,
    provisionalChatId,
    state.chatMessages,
    worktreeLocalId,
  ]);

  useEffect(() => {
    failedCommandErrorsRef.current = state.failedCommandErrors;
    failedCommandRefusalsRef.current = state.failedCommandRefusals;
    for (const [sourceChatId, pending] of pendingFirstSendsRef.current) {
      const error =
        pending.commandId === undefined
          ? undefined
          : state.failedCommandErrors[pending.commandId];
      if (error !== undefined) {
        if (!pending.adopting) pending.giveBack();
        rollbackPendingFirstSend(sourceChatId, pending);
        if (!isCloudLocalId(pending.workspaceLocalId)) {
          showSendFailure({
            chatId: pending.chatId ?? sourceChatId,
            message: error,
            authored:
              pending.commandId !== undefined &&
              state.failedCommandRefusals?.[pending.commandId] !== undefined,
          });
        }
      }
    }
    for (const commandId of [...acceptedSendsRef.current.keys()]) {
      const error = state.failedCommandErrors[commandId];
      if (error !== undefined) {
        failAcceptedSend(commandId, error);
      } else if (state.completedCommandIds.includes(commandId)) {
        acceptedSendsRef.current.delete(commandId);
      }
    }
  }, [
    failAcceptedSend,
    rollbackPendingFirstSend,
    showSendFailure,
    state.completedCommandIds,
    state.failedCommandErrors,
    state.failedCommandRefusals,
  ]);
  const planModeRef = useRef(composerPlanMode);
  const thinkingLevelRef = useRef(composerThinkingLevel);
  const proposalModeRef = useRef(composerProposalMode);
  useEffect(() => {
    planModeRef.current = composerPlanMode;
    thinkingLevelRef.current = composerThinkingLevel;
    proposalModeRef.current = composerProposalMode;
  }, [composerPlanMode, composerThinkingLevel, composerProposalMode]);
  const projectedPlanMode = activeSummary?.planMode;
  const projectedThinkingLevel = activeSummary?.thinkingLevel;
  useEffect(() => {
    if (!effectiveChatId) return;
    if (
      projectedPlanMode === undefined &&
      projectedThinkingLevel === undefined
    ) {
      return;
    }
    seedTabSettings(effectiveChatId, {
      planMode: projectedPlanMode ?? planModeRef.current ?? false,
      proposalMode: proposalModeRef.current ?? 'optional',
      thinkingLevel:
        projectedThinkingLevel ?? thinkingLevelRef.current ?? 'off',
    });
  }, [
    effectiveChatId,
    projectedPlanMode,
    projectedThinkingLevel,
    seedTabSettings,
  ]);

  const fireComposerSetter = (
    command: {
      type: string;
      target: { workspaceLocalId: string; worktreeLocalId: string };
      payload: unknown;
    },
    onError?: (
      result?: Awaited<
        ReturnType<NonNullable<RemoteControlPanelProps['onSendCommand']>>
      >,
    ) => void,
  ): Promise<boolean> => {
    return onSendCommand(command)
      .then((result) => {
        if (result.error !== undefined) {
          onError?.(result);
          return false;
        }
        return true;
      })
      .catch(() => {
        onError?.();
        return false;
      });
  };
  const createNewChatRef = useRef(handleCreateNewChat);
  useEffect(() => {
    createNewChatRef.current = handleCreateNewChat;
  });
  const stableCreateNewChat = useCallback((): void => {
    createNewChatRef.current();
  }, []);
  useEffect(() => {
    if (!onRegisterCreateChat) return;
    if (sharedChat) {
      onRegisterCreateChat(null);
      return;
    }
    onRegisterCreateChat(stableCreateNewChat);
    return (): void => {
      onRegisterCreateChat(null);
    };
  }, [onRegisterCreateChat, sharedChat, stableCreateNewChat]);

  const pendingPlanCommands = useRef(
    new Map<string, (activated: boolean) => void>(),
  );
  const planCommandEpoch = useRef(0);
  const planCommandState = useRef({
    completed: state.completedCommandIds,
    failed: state.failedCommandErrors,
  });
  useEffect(() => {
    planCommandState.current = {
      completed: state.completedCommandIds,
      failed: state.failedCommandErrors,
    };
    for (const [commandId, finish] of pendingPlanCommands.current) {
      if (state.failedCommandErrors[commandId] !== undefined) finish(false);
      else if (state.completedCommandIds.includes(commandId)) finish(true);
    }
  }, [state.completedCommandIds, state.failedCommandErrors]);
  useEffect(() => {
    const pending = pendingPlanCommands.current;
    return () => {
      planCommandEpoch.current += 1;
      for (const finish of pending.values()) finish(false);
    };
  }, [sessionId]);

  const handlePlanModeCommand = async (next: boolean): Promise<boolean> => {
    if (!effectiveChatId) return false;
    const epoch = planCommandEpoch.current;
    const deadline = Date.now() + REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS;
    try {
      const result = await onSendCommand(
        buildRemoteControlChatSetPlanModeCommand({
          workspaceLocalId,
          worktreeLocalId,
          chatId: effectiveChatId,
          planMode: next,
        }),
      );
      if (
        epoch !== planCommandEpoch.current ||
        result.ok === false ||
        result.error !== undefined
      )
        return false;
      if (result.ok === true || result.result !== undefined) return true;
      return await new Promise<boolean>((resolve) => {
        const finish = (activated: boolean): void => {
          clearTimeout(timer);
          pendingPlanCommands.current.delete(result.commandId);
          resolve(activated);
        };
        const timer = setTimeout(
          () => finish(false),
          Math.max(0, deadline - Date.now()),
        );
        pendingPlanCommands.current.set(result.commandId, finish);
        const latest = planCommandState.current;
        if (latest.failed[result.commandId] !== undefined) finish(false);
        else if (latest.completed.includes(result.commandId)) finish(true);
      });
    } catch {
      return false;
    }
  };
  const handleThinkingLevelCommand = (next: ThinkingSetting): void => {
    if (!effectiveChatId) return;
    const previous = effectiveThinkingSetting;
    const commandChatId = activeChatId;
    if (isCloudChat) {
      setThinkingSettingOverrides((current) => ({
        ...current,
        [commandChatId]: next,
      }));
    }
    void fireComposerSetter(
      buildRemoteControlChatSetThinkingLevelCommand({
        workspaceLocalId,
        worktreeLocalId,
        chatId: effectiveChatId,
        thinkingLevel: next,
      }),
      (): void => {
        if (isCloudChat) {
          setThinkingSettingOverrides((current) => ({
            ...current,
            [commandChatId]: previous,
          }));
        }
        setThinkingLevel(
          effectiveChatId,
          previous === 'default' ? (composerThinkingLevel ?? 'high') : previous,
        );
      },
    );
  };
  const handleFastModeCommand = (next: boolean): void => {
    if (fastModeSupported === false && next) return;
    setFastModeOverride({ chatId: activeChatId, value: next });
    if (!effectiveChatId) return;
    const clearMatchingOverride = (): void => {
      setFastModeOverride((current) =>
        current?.chatId === activeChatId && current.value === next
          ? null
          : current,
      );
    };
    void onSendCommand(
      buildRemoteControlChatSetFastModeCommand({
        workspaceLocalId,
        worktreeLocalId,
        chatId: effectiveChatId,
        fastMode: next,
      }),
    )
      .then(({ commandId }) => {
        setFastModeOverride((current) =>
          current?.chatId === activeChatId && current.value === next
            ? { ...current, commandId }
            : current,
        );
      })
      .catch(clearMatchingOverride);
  };
  const handleModelCommand = (
    nextModel: string,
    executionHarness?: AgentExecutionHarness,
  ): Promise<boolean> => {
    if (!effectiveChatId && !awaitingFirstCloudChat)
      return Promise.resolve(false);
    const selectionToken = Symbol();
    setModelOverride({
      chatId: activeChatId,
      model: nextModel,
      executionHarness,
      selectionToken,
    });
    setModelModeOverride({
      chatId: activeChatId,
      mode: 'manual',
      selectionToken,
    });
    const clearMatchingOverride = (): void => {
      setModelOverride((current) =>
        current?.selectionToken === selectionToken ? null : current,
      );
      setModelModeOverride((current) =>
        current?.selectionToken === selectionToken ? null : current,
      );
    };
    return onSendCommand(
      buildRemoteControlChatSetModelCommand({
        workspaceLocalId,
        worktreeLocalId,
        chatId: effectiveChatId ?? provisionalChatId,
        model: nextModel,
        executionHarness,
      }),
    )
      .then(({ commandId, ok, error }) => {
        if (ok === false || error !== undefined) {
          clearMatchingOverride();
          throw new RemoteControlCommandFailure(
            error ?? 'The desktop could not change the model.',
          );
        }
        setModelOverride((current) =>
          current?.selectionToken === selectionToken
            ? { ...current, commandId }
            : current,
        );
        setModelModeOverride((current) =>
          current?.selectionToken === selectionToken
            ? { ...current, commandId }
            : current,
        );
        return true;
      })
      .catch((cause: unknown) => {
        clearMatchingOverride();
        throw cause;
      });
  };
  const handleAutoModelCommand = (): void => {
    if (!effectiveChatId && !awaitingFirstCloudChat) return;
    const selectionToken = Symbol();
    setModelModeOverride({
      chatId: activeChatId,
      mode: 'auto',
      selectionToken,
    });
    const clearMatchingOverride = (): void => {
      setModelModeOverride((current) =>
        current?.selectionToken === selectionToken ? null : current,
      );
    };
    void onSendCommand(
      buildRemoteControlChatSetModelCommand({
        workspaceLocalId,
        worktreeLocalId,
        chatId: effectiveChatId ?? provisionalChatId,
        selectionMode: 'auto',
      }),
    )
      .then(({ commandId, error }) => {
        if (error !== undefined) {
          clearMatchingOverride();
          return;
        }
        setModelModeOverride((current) =>
          current?.selectionToken === selectionToken
            ? { ...current, commandId }
            : current,
        );
      })
      .catch(clearMatchingOverride);
  };
  const handlePluginSelectionsCommand = (
    next: RemoteControlChatTabPluginSelections,
    base?: PluginsPickerSaveBase,
  ): Promise<void> => {
    setPluginOverride({
      chatId: activeChatId,
      selections: next,
      fingerprint: pluginSelectionsFingerprint(next),
      ...(isCloudLocalId(workspaceLocalId)
        ? {}
        : { reported: reportedPlugins }),
    });
    if (!effectiveChatId) return Promise.resolve();
    const command = buildRemoteControlChatSetPluginSelectionsCommand({
      workspaceLocalId,
      worktreeLocalId,
      chatId: effectiveChatId,
      selections: next,
      ...(isCloudLocalId(workspaceLocalId) &&
      base?.defaultsRevision !== undefined
        ? { basedOnDefaultsRevision: base.defaultsRevision }
        : {}),
    });
    const clearMatchingOverride = (): void => {
      setPluginOverride((current) =>
        current?.chatId === activeChatId &&
        current.fingerprint === pluginSelectionsFingerprint(next)
          ? null
          : current,
      );
    };
    if (!isCloudLocalId(workspaceLocalId))
      return withPickerRefusal(
        saveRemoteControlChatPluginSelections(onSendCommand, {
          workspaceLocalId,
          worktreeLocalId,
          chatId: effectiveChatId,
          selections: next,
          ...pickerBase(base),
        }),
      ).catch((error: unknown) => {
        clearMatchingOverride();
        throw error;
      });
    return onSendCommand(command)
      .then((response) => {
        if (response.error !== undefined) {
          clearMatchingOverride();
          if (response.errorCode === 'workspace_defaults_changed')
            throw new PluginsPickerDefaultsChangedError();
          throw new Error(response.error);
        }
      })
      .catch((error: unknown) => {
        clearMatchingOverride();
        throw error instanceof Error
          ? error
          : new Error('Capability selection update failed');
      });
  };

  const streamingChatIds = useMemo(() => {
    const set = new Set<string>();
    for (const m of state.chatMessages) {
      if (
        m.scope === 'worktree' &&
        m.worktreeLocalId === worktreeLocalId &&
        (m.status === 'streaming' || m.status === 'pending')
      ) {
        set.add(m.localChatId);
      }
    }
    return set;
  }, [state.chatMessages, worktreeLocalId]);

  const handleSend = async (
    text: string,
    context: ChatPanelSendContext,
  ): Promise<void> => {
    const trimmed = text.trim();
    if (
      !trimmed &&
      !context.cloudAttachments?.length &&
      !context.fileReferences?.length
    )
      return;
    setRestoredFirstMessage(null);
    const cloudTurnTiming = isCloudLocalId(workspaceLocalId)
      ? createCloudSubmissionTiming('send')
      : undefined;
    const sendChatId = activeChatId;
    const reportsSendFailure = !isCloudLocalId(workspaceLocalId);
    setSendFailure(null);
    const signature = JSON.stringify({
      text: trimmed,
      attachments: context.cloudAttachments,
      fileReferences: context.fileReferences,
      planMode: composerPlanMode,
      planReviewApproval: context.planReviewApproval,
      thinkingLevel: transmittedThinkingLevel,
      proposalMode: composerProposalMode,
      fastMode: fastModeTouched ? effectiveFastMode : undefined,
      selectedRepoId: wireSelectedRepoId,
    });
    const attachmentAttempt = context.cloudAttachments?.length
      ? attachmentSendIdentity(
          ['code', workspaceLocalId, worktreeLocalId, sendChatId],
          signature,
          generateClientChatId,
        )
      : undefined;
    const userMessageId =
      attachmentAttempt?.userMessageId ?? generateClientChatId();
    context.onSubmissionIdentity?.(userMessageId);
    const payload = buildChatSendPayload({
      workspaceLocalId,
      worktreeLocalId,
      selectedChatId: effectiveChatId ?? null,
      text: trimmed,
      userMessageId,
      fileReferences: sharedChat ? undefined : context.fileReferences,
      cloudAttachments: sharedChat ? undefined : context.cloudAttachments,
      planReviewApproval: sharedChat ? undefined : context.planReviewApproval,
      planMode:
        context.planReviewApproval || sharedChat
          ? false
          : canUsePlanMode
            ? composerPlanMode
            : false,
      thinkingLevel: sharedChat ? undefined : transmittedThinkingLevel,
      proposalMode: sharedChat ? undefined : composerProposalMode,
      fastMode: !sharedChat && fastModeTouched ? effectiveFastMode : undefined,
      selectedRepoId: sharedChat ? undefined : wireSelectedRepoId,
    });
    if (cloudTurnTiming !== undefined)
      bindCloudSubmissionTiming(payload, cloudTurnTiming);
    const returned: ReturnedSend = context.planReviewApproval
      ? { text: '', fileReferences: [] }
      : {
          text: trimmed,
          fileReferences: cloudFileReferencesForEditor(context.fileReferences),
        };
    let startedFirstSend: PendingFirstSend | undefined;
    const giveBack = (targetChatId?: string): void => {
      const returnChatId =
        targetChatId ??
        (startedFirstSend && firstSendReturnChatId(startedFirstSend));
      const returnKey =
        returnChatId === undefined ? activeDraftKey : draftKeyOf(returnChatId);
      keepReturnedSend(returnKey, returned);
      returnSentFiles(returnKey, context.cloudAttachments);
    };
    const pendingFirstSend =
      sendChatId === provisionalChatId || sendChatId === firstSend?.chatId
        ? pendingFirstSendsRef.current.get(provisionalChatId)
        : undefined;
    if (pendingFirstSend) {
      const id =
        cloudTurnTiming === undefined
          ? `local-queue-${worktreeLocalId}-${Date.now()}-${pendingFirstSend.buffered.length}`
          : conversationV2RequestEntryId(cloudTurnTiming.requestId);
      const buffered: BufferedFirstChatSend = {
        id,
        userMessageId,
        giveBack,
        payload,
        attachments: context.cloudAttachments,
        attachmentAttempt: attachmentAttempt
          ? { key: attachmentAttempt.key, signature }
          : undefined,
      };
      const delivery = new Promise<void>((resolveDelivery, rejectDelivery) => {
        buffered.resolveDelivery = resolveDelivery;
        buffered.rejectDelivery = rejectDelivery;
      });
      pendingFirstSend.buffered.push(buffered);
      if (context.optimisticLocalId !== undefined)
        rollbackOptimisticSend(sendChatId, {
          localId: context.optimisticLocalId,
        });
      setLocalQueuedMessages((current) => [
        ...current,
        {
          chatId: provisionalChatId,
          message: {
            id,
            text: trimmed,
            origin: 'portal',
            promptSource: 'human',
            enqueuedAtMs: Date.now(),
          },
        },
      ]);
      return delivery;
    }
    const { optimisticLocalId } = context;
    if (!effectiveChatId) {
      const startedChatId = isCloudChat
        ? `${CLOUD_ID_PREFIX}${crypto.randomUUID()}`
        : undefined;
      if (startedChatId !== undefined) payload.startedChatId = startedChatId;
      const pending: PendingFirstSend = {
        draftKey: provisionalDraftKey,
        startedChatId,
        workspaceLocalId,
        worktreeLocalId,
        userMessageId,
        selectedChatId: sendChatId,
        buffered: [],
        stopRequested: false,
        giveBack,
        optimisticLocalId,
        adopting: false,
      };
      pending.deadlineTimer = setTimeout(() => {
        rollbackPendingFirstSend(sendChatId, pending);
      }, REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS);
      pendingFirstSendsRef.current.set(sendChatId, pending);
      startedFirstSend = pending;
      setFirstSends((current) => ({
        ...current,
        [provisionalDraftKey]: { userMessageId, chatId: startedChatId },
      }));
    }
    if (optimisticLocalId !== undefined) {
      bindOptimisticSend(sendChatId, { optimisticLocalId, userMessageId });
    }
    return (async (): Promise<void> => {
      try {
        if (notSentFirstMessage !== null) await withdrawFirstMessage('dismiss');
        const result = await onSendCommand({
          type: 'portal.chat.send',
          target: { workspaceLocalId, worktreeLocalId },
          payload,
        });
        if (result.ok === false || result.error !== undefined) {
          throw sendResultError(result, 'First portal chat send failed.');
        }
        if (attachmentAttempt)
          completeAttachmentSendIdentity(attachmentAttempt.key);
        const receiptMessageId = result.result?.userMessageId;
        const appliedMessageId =
          typeof receiptMessageId === 'string'
            ? receiptMessageId
            : userMessageId;
        const threadMessages =
          chatStoreApi.getState().threads[sendChatId]?.messages ?? [];
        const alreadyCommitted = threadMessages.some(
          (message) =>
            message.role === 'user' &&
            message.messageId === appliedMessageId &&
            !isOptimisticMessage(message),
        );
        const echoNotOwnedHere =
          result.result?.optimisticEchoOwnedByHost === true ||
          result.result?.outcome === 'already_applied' ||
          alreadyCommitted;
        if (optimisticLocalId !== undefined && echoNotOwnedHere) {
          rollbackOptimisticSend(sendChatId, { localId: optimisticLocalId });
        }
        const next = result.chatId;
        const pending = pendingFirstSendsRef.current.get(sendChatId);
        if (
          startedFirstSend !== undefined &&
          pending === undefined &&
          startedFirstSend.chatId === undefined
        ) {
          startedFirstSend.chatId = next;
          const late: FirstChatSend = {
            userMessageId,
            chatId: next ?? startedFirstSend.startedChatId,
            answered: next !== undefined,
          };
          const saved = firstChatSendOf(provisionalDraftKey);
          if (saved === undefined || saved.userMessageId === userMessageId)
            saveFirstChatSend(provisionalDraftKey, late);
          setFirstSends((current) =>
            current[provisionalDraftKey] === undefined
              ? { ...current, [provisionalDraftKey]: late }
              : current,
          );
        }
        if (pending) {
          pending.commandId = result.commandId;
          if (failedCommandErrorsRef.current[result.commandId] !== undefined) {
            throw sendResultError(
              {
                error: failedCommandErrorsRef.current[result.commandId],
                errorCode:
                  failedCommandRefusalsRef.current?.[result.commandId]?.code,
              },
              'Portal chat send failed.',
            );
          }
        }
        if (reportsSendFailure && (!pending || next)) {
          acceptedSendsRef.current.set(result.commandId, {
            chatId: next ?? sendChatId,
            userMessageId: appliedMessageId,
            giveBack,
            optimisticLocalId: echoNotOwnedHere ? undefined : optimisticLocalId,
          });
          const streamedError =
            failedCommandErrorsRef.current[result.commandId];
          if (streamedError !== undefined) {
            failAcceptedSend(result.commandId, streamedError);
          }
        }
        if (pending && next) {
          await adoptPendingFirstSend(sendChatId, next, pending);
        }
      } catch (error) {
        const returnChatId =
          startedFirstSend && firstSendReturnChatId(startedFirstSend);
        const pending = pendingFirstSendsRef.current.get(sendChatId);
        if (
          pending === undefined &&
          firstChatSendOf(provisionalDraftKey)?.userMessageId ===
            userMessageId &&
          startedFirstSend?.chatId === undefined
        )
          saveFirstChatSend(provisionalDraftKey, undefined);
        if (pending) {
          rollbackPendingFirstSend(sendChatId, pending);
        } else if (optimisticLocalId !== undefined) {
          rollbackOptimisticSend(sendChatId, { localId: optimisticLocalId });
        }
        if (reportsSendFailure) {
          setSendFailure({
            chatId: returnChatId ?? sendChatId,
            message: sendFailureMessage(error),
            authored: isAuthoredSendFailure(error),
          });
        }
        throw returnChatId === undefined
          ? error
          : new BufferedSendFailure(returnChatId, error);
      }
    })();
  };

  const handleCancelQueuedMessage = (messageId: string): boolean => {
    const pending = pendingFirstSendsRef.current.get(provisionalChatId);
    if (!pending) return false;
    const bufferedIndex = pending.buffered.findIndex(
      (buffered) => buffered.id === messageId,
    );
    if (bufferedIndex === -1) return false;
    const [buffered] = pending.buffered.splice(bufferedIndex, 1);
    if (buffered)
      discardBufferedFirstSend(
        buffered,
        provisionalChatId,
        'cancelled',
        webCoreRef.current,
      );
    setLocalQueuedMessages((current) =>
      current.filter((entry) => entry.message.id !== messageId),
    );
    return true;
  };

  const handleStop = (): void => {
    if (firstMessageWaiting && showsFirstMessage) {
      void withdrawFirstMessage('stop').catch(() => undefined);
      return;
    }
    if (!effectiveChatId) {
      const pending = pendingFirstSendsRef.current.get(activeChatId);
      if (pending) {
        pending.stopRequested = true;
      }
      return;
    }
    void (async (): Promise<void> => {
      try {
        await onSendCommand({
          type: 'portal.chat.cancel',
          target: { workspaceLocalId, worktreeLocalId },
          payload: {
            projectId: workspaceLocalId,
            worktreeId: worktreeLocalId,
            chatId: effectiveChatId,
          },
        });
      } catch {}
    })();
  };

  const cloudQuestion = useCloudComposerQuestion(
    isCloudChat ? activeChatId : undefined,
  );
  const askUserInteraction = useRemoteControlAskUserQuestionInteraction({
    states: activeSummary?.pendingQuestions,
    workspaceLocalId,
    worktreeLocalId,
    chatId: effectiveChatId,
    disconnected: commandsDisabled,
    failedCommandErrors: state.failedCommandErrors,
    onSendCommand,
  });
  const remoteControlQuestion = useRemoteControlComposerQuestion(
    isCloudChat ? null : askUserInteraction,
    isCloudChat
      ? undefined
      : {
          workspaceLocalId,
          chatId: effectiveChatId,
          offline: commandsDisabled || activeSummary === undefined,
        },
  );
  const modelAccessInteraction = useRemoteControlModelAccessRecoveryInteraction(
    {
      messages: snapshotMessages,
      turnActive: activeSummary?.turnActive === true,
      disabled:
        commandsDisabled ||
        isCloudChat ||
        !promptingEnabled ||
        accessLost ||
        effectiveChatId === undefined,
      onSelectModel: (model) => handleModelCommand(model),
      onResend: (text) => handleSend(text, {}),
    },
  );

  const visibleHostEntryIds = useMemo(
    () =>
      new Set([
        ...(activeSummary?.queuedMessages ?? []).map((message) => message.id),
        ...snapshotViewMessages.flatMap((message) =>
          message.clientRequestId === undefined
            ? []
            : [conversationV2RequestEntryId(message.clientRequestId)],
        ),
      ]),
    [activeSummary?.queuedMessages, snapshotViewMessages],
  );
  useEffect(() => {
    if (visibleHostEntryIds.size === 0) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setLocalQueuedMessages((current) => {
        const next = current.filter(
          (entry) => !visibleHostEntryIds.has(entry.message.id),
        );
        return next.length === current.length ? current : next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [setLocalQueuedMessages, visibleHostEntryIds]);

  const queuedMessages = useMemo(() => {
    const pendingTargetChatId =
      pendingAdoptionTargets[provisionalChatId] ?? unansweredFirstChatId;
    const showPendingQueue =
      activeChatId === provisionalChatId ||
      activeChatId === pendingTargetChatId;
    return [
      ...(heldFirstMessageEntry === null ? [] : [heldFirstMessageEntry]),
      ...(isCloudChat
        ? (activeSummary?.queuedMessages ?? [])
        : (activeSummary?.queuedMessages ?? []).map(hideCreditHeldForceAction)),
      ...(showPendingQueue
        ? localQueuedMessages
            .filter((entry) => entry.chatId === provisionalChatId)
            .map((entry) => entry.message)
            .filter((message) => !visibleHostEntryIds.has(message.id))
        : []),
    ];
  }, [
    activeSummary?.queuedMessages,
    activeChatId,
    heldFirstMessageEntry,
    isCloudChat,
    localQueuedMessages,
    pendingAdoptionTargets,
    provisionalChatId,
    unansweredFirstChatId,
    visibleHostEntryIds,
  ]);
  const pendingQueuedMessageIds = useMemo(() => {
    const pendingTargetChatId =
      pendingAdoptionTargets[provisionalChatId] ?? unansweredFirstChatId;
    const showPendingQueue =
      activeChatId === provisionalChatId ||
      activeChatId === pendingTargetChatId;
    const ids = new Set<string>();
    if (heldFirstMessageEntry !== null) ids.add(heldFirstMessageEntry.id);
    if (showPendingQueue) {
      for (const entry of localQueuedMessages) {
        if (
          entry.chatId === provisionalChatId &&
          !visibleHostEntryIds.has(entry.message.id)
        ) {
          ids.add(entry.message.id);
        }
      }
    }
    return ids.size > 0 ? ids : undefined;
  }, [
    activeChatId,
    heldFirstMessageEntry,
    localQueuedMessages,
    pendingAdoptionTargets,
    provisionalChatId,
    unansweredFirstChatId,
    visibleHostEntryIds,
  ]);

  const firstSendInFlight =
    queuedMessages.length > 0 && snapshotViewMessages.length === 0;

  const [voiceModeHost, setVoiceModeHost] = useState<HTMLElement | null>(null);
  const voiceModeComputerName =
    useSelectedDirectComputerClient().selection?.name;
  return (
    <RemoteControlTranscriptReadProviders
      host={transcriptReadHost}
      primaryContentReads={targetCapabilities.primaryContentReads === true}
    >
      <Surface
        ref={setVoiceModeHost}
        as="section"
        variant="workspace-panel"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
        data-testid="remote-control-panel-chat"
      >
        <VoiceModeViewHost
          element={voiceModeHost}
          title={activeSummary?.title ?? null}
          computerName={voiceModeComputerName ?? null}
          renderProductMark={renderVoiceModeProductMark}
        >
          {!hideChatTabBar && showChatTabBar && (
            <div className="shrink-0">
              <ChatTabBar
                summaries={tabSummaries}
                selectedChatId={effectiveChatId ?? null}
                onSelect={handleSelectChatTab}
                onCreateNew={sharedChat ? undefined : handleCreateNewChat}
                onCloseChat={
                  commandsDisabled || sharedChat ? undefined : handleCloseChat
                }
                streamingChatIds={streamingChatIds}
                {...(isCloudChat && effectiveChatId
                  ? {
                      trailing: (
                        <CloudChatSecrets
                          key={effectiveChatId}
                          chatId={effectiveChatId}
                        />
                      ),
                    }
                  : {})}
              />
            </div>
          )}
          {isCloudChat &&
          effectiveChatId &&
          (hideChatTabBar || !showChatTabBar) ? (
            <div className="absolute right-2 top-2 z-10">
              <CloudChatSecrets
                key={effectiveChatId}
                chatId={effectiveChatId}
              />
            </div>
          ) : null}
          <div className="flex min-h-0 flex-1 flex-col">
            <PipelineRunReceiptHostProvider host={pipelineRunHost}>
              <ModelAccessRecoveryInteractionProvider
                value={modelAccessInteraction}
              >
                <AgentCardHeaderActionContext.Provider
                  value={cloudTaskStops.agentCardTaskStop}
                >
                  <RemoteControlFailureRecoveryPanel
                    recovery={{
                      target: {
                        projectId: workspaceLocalId,
                        worktreeId: worktreeLocalId,
                        chatId: activeChatId,
                      },
                      messages: snapshotMessages,
                      turnEnd: activeSummary?.lastTurnEnd,
                      turnActive: activeSummary?.turnActive,
                      supported:
                        failureRetrySupported &&
                        !isCloudChat &&
                        activeWorkspace?.type !== 'cowork',
                      disabled: commandsDisabled || Boolean(sharedChat),
                    }}
                    watchedGitHubItems={state.watchers}
                    onDeleteWatcher={deleteWatcher}
                    renderLatestTurnAction={(context) =>
                      renderLatestTurnAction?.(activeChatId, context)
                    }
                    worktreeTipContext={
                      activeWorkspace?.type === 'cowork'
                        ? undefined
                        : worktreeTipContext
                    }
                    forkContext={
                      sharedChat ? undefined : activeSummary?.forkContext
                    }
                    composerNotice={
                      <>
                        {transcriptPending &&
                        snapshotViewMessages.length > 0 ? (
                          <ComposerNoticeRank kind="transcript-pending">
                            <TranscriptPendingNotice />
                          </ComposerNoticeRank>
                        ) : null}
                        {composerNotice?.(activeChatId)}
                        {!sharedChat &&
                        activeSummary?.providerType === 'antigravity' &&
                        resumeFailedMessage ? (
                          <ComposerNoticeRank kind="resume-failed">
                            <SessionResumeNotice
                              disabled={
                                commandsDisabled ||
                                streamingChatIds.has(activeChatId)
                              }
                              onCreateChat={() =>
                                createNewChat({
                                  text: resumeFailedMessage.text,
                                  model: activeSummary?.model,
                                  pluginSelections: structuredClone(
                                    activeSummary?.pluginSelectionsDetail,
                                  ),
                                })
                              }
                            />
                          </ComposerNoticeRank>
                        ) : null}
                        {!isCloudChat &&
                          creditNoticeVisibility({
                            creditHeld: queuedMessages.some(
                              (row) =>
                                row.retryBlockedReason ===
                                'insufficient_credits',
                            ),
                            noBillingSource: false,
                            aiCreditsBannerVisible: false,
                          }).queuedCreditNoticeVisible && (
                            <ComposerNoticeRank kind="credits-held">
                              <CreditsNotice
                                condition="queued_held"
                                heldUntilRetry={queuedMessages.some(
                                  (row) => row.heldUntilRetry === true,
                                )}
                                owner={REMOTE_CONTROL_QUEUED_CREDITS_OWNER}
                                placement="composer"
                                purchase={
                                  REMOTE_CONTROL_QUEUED_CREDITS_PURCHASE
                                }
                              />
                            </ComposerNoticeRank>
                          )}
                        {sendFailure?.chatId === activeChatId ? (
                          <ComposerNoticeRank kind="send-refused">
                            <SendFailureNotice
                              message={sendFailure.message}
                              authored={sendFailure.authored === true}
                              onDismiss={(): void => setSendFailure(null)}
                            />
                          </ComposerNoticeRank>
                        ) : null}
                        {notSentFirstMessage !== null ? (
                          <ComposerNoticeRank kind="first-send-failed">
                            <SendFailureNotice
                              message={notSentFirstMessage.message}
                              title={notSentFirstMessage.title}
                              onDismiss={() => {
                                void withdrawFirstMessage('dismiss').catch(
                                  () => undefined,
                                );
                              }}
                              onEdit={(): void =>
                                editFirstMessage(notSentFirstMessage.text)
                              }
                            />
                          </ComposerNoticeRank>
                        ) : null}
                      </>
                    }
                    sendBlocked={
                      firstMessageBlocksSend || modelOverride !== null
                    }
                    draftCarryKey={
                      resumeRecoveryDraftChats.has(activeChatId) ||
                      carriedComposerDrafts.has(
                        resumeRecoveryDraftKey(activeChatId),
                      )
                        ? resumeRecoveryDraftKey(activeChatId)
                        : heldFirstMessage !== undefined && showsFirstMessage
                          ? provisionalDraftKey
                          : undefined
                    }
                    firstSendAnswered={firstSend?.answered}
                    startedAsChatId={
                      continuesProvisionalChat ? provisionalChatId : undefined
                    }
                    restoreDraft={
                      restoresFirstMessage === null
                        ? undefined
                        : {
                            key: `${activeChatId}:${restoresFirstMessage.nonce}`,
                            text: restoresFirstMessage.text,
                          }
                    }
                    usageLimit={activeSummary?.usageLimit}
                    claudeConnectorAvailability={
                      activeSummary?.claudeConnectorAvailability
                    }
                    planReview={sharedChat ? null : activeSummary?.planReview}
                    question={cloudQuestion ?? remoteControlQuestion}
                    chatId={activeChatId}
                    snapshotMessages={snapshotMessages}
                    snapshotHasOlderMessages={
                      state.cloudChatHasOlderMessages?.[activeChatId]
                    }
                    snapshotTurnGroups={activeSummary?.chatTurnGroups}
                    projectName={activeWorkspace?.name}
                    transcriptEpoch={transcriptEpochByChat?.[activeChatId]}
                    turnActive={activeSummary?.turnActive}
                    settingApplication={activeSummary?.settingApplication}
                    turnSettings={activeSummary?.turnSettings}
                    waitingDelegationIds={activeSummary?.waitingDelegationIds}
                    backgroundDelegations={activeSummary?.backgroundDelegations}
                    backgroundTasks={cloudBackgroundTasks}
                    backgroundTaskActions={chatBackgroundTaskActions(
                      isCloudChat,
                      cloudTaskStops.backgroundTaskActions,
                    )}
                    {...(cloudTaskStops.onStopAllBackgroundWork === undefined
                      ? {}
                      : {
                          onStopAllBackgroundWork:
                            cloudTaskStops.onStopAllBackgroundWork,
                        })}
                    backgroundWorkNotice={
                      isCloudChat ? (
                        <CloudBackgroundWorkCapNotice chatId={activeChatId} />
                      ) : null
                    }
                    backgroundProcesses={state.backgroundProcesses.filter(
                      (process) =>
                        process.chatId === activeChatId &&
                        process.workspaceLocalId === workspaceLocalId &&
                        process.worktreeLocalId === worktreeLocalId,
                    )}
                    snapshotMessagesAuthoritative={
                      snapshotMessagesAuthoritativeByChat?.[activeChatId]
                    }
                    queuedMessages={queuedMessages}
                    inputDelivery={activeSummary?.inputDelivery}
                    steeringCapabilities={activeSummary?.steeringCapabilities}
                    queueTargetReady={activeSummary !== undefined}
                    providerType={activeProviderType}
                    thinkingProviderHint={thinkingProviderHint}
                    onSend={
                      commandsDisabled || chatUnknown ? undefined : handleSend
                    }
                    onStop={commandsDisabled ? undefined : handleStop}
                    onCancelQueuedMessage={handleCancelQueuedMessage}
                    pendingQueuedMessageIds={pendingQueuedMessageIds}
                    onQueueReordered={isCloudChat ? undefined : retryChatList}
                    emptyState={
                      chatUnknown && chatListStatus === 'failed' ? (
                        <ErrorState
                          space="panel"
                          message="Couldn't load this worktree's chats."
                          onRetry={retryChatList}
                          testId="remote-control-chat-list-failed"
                        />
                      ) : undefined
                    }
                    historyLoading={
                      (chatUnknown && chatListStatus === 'loading') ||
                      transcriptPending ||
                      historyLoading ||
                      ((activeSummary?.messageCount ?? 0) > 0 &&
                        snapshotViewMessages.length === 0)
                    }
                    firstSendInFlight={firstSendInFlight}
                    worktreeSetup={activeWorktreeSetup}
                    firstMessageHeld={firstMessageWaiting && showsFirstMessage}
                    sessionId={
                      isCloudLocalId(workspaceLocalId) ? sessionId : undefined
                    }
                    workspaceLocalId={workspaceLocalId}
                    worktreeLocalId={worktreeLocalId}
                    modelLabel={activeSummary?.modelLabel}
                    model={effectiveModel}
                    availableModels={availableModels}
                    providerAvailability={providerAvailability}
                    capturedHarness={effectiveHarness}
                    modelHarnessLocked={activeSummary?.modelHarnessLocked}
                    usage={activeSummary?.usage}
                    streamingStatus={activeSummary?.streamingStatus}
                    onSelectModel={handleModelCommand}
                    modelSelectionMode={
                      effectiveModelMode === 'auto' ? 'auto' : undefined
                    }
                    modelRoutingSupported={
                      activeSummary?.modelRoutingSupported === true
                    }
                    onSelectAuto={handleAutoModelCommand}
                    pluginSelections={effectivePluginSelections}
                    inheritedPluginSelections={
                      activeSummary?.inheritedPluginSelectionsDetail
                    }
                    pluginDefaultsRevision={
                      activeSummary?.pluginDefaultsRevision
                    }
                    onChangePluginSelections={handlePluginSelectionsCommand}
                    deferredPluginPolicy={
                      targetCapabilities.deferredPluginPolicy === true &&
                      typeof activeSummary?.deferredToolsAllowed ===
                        'boolean' &&
                      ['claude', 'codex', 'copilot'].includes(
                        thinkingProviderHint ?? '',
                      ) &&
                      !commandsDisabled &&
                      effectiveChatId
                        ? {
                            key: JSON.stringify([
                              workspaceLocalId,
                              worktreeLocalId,
                              effectiveChatId,
                            ]),
                            allowed: activeSummary.deferredToolsAllowed,
                            save: (selections, allowed, base): Promise<void> =>
                              withPickerRefusal(
                                saveRemoteControlDeferredPluginPolicy(
                                  onSendCommand,
                                  {
                                    kind: 'worktree',
                                    workspaceLocalId,
                                    worktreeLocalId,
                                    chatId: effectiveChatId,
                                    selections,
                                    ...pickerBase(base),
                                    deferredToolsAllowed: allowed,
                                  },
                                ),
                              ),
                          }
                        : undefined
                    }
                    {...(isCloudChat && !sharedChat ? { mcpSignIn } : {})}
                    {...(pluginSelectionsUnavailable === undefined
                      ? {}
                      : { pluginSelectionsUnavailable })}
                    {...(unreadPluginSelections === undefined
                      ? {}
                      : { unreadPluginSelections })}
                    visibleStatus={visibleStatus}
                    fastMode={effectiveFastMode}
                    speed={effectiveSpeed}
                    fastModeSupported={fastModeSupported}
                    onFastModeChange={handleFastModeCommand}
                    onPlanModeCommand={handlePlanModeCommand}
                    canUsePlanMode={canUsePlanMode}
                    onThinkingLevelCommand={handleThinkingLevelCommand}
                    thinkingLevelOverride={displayedThinkingLevel}
                    allowThinkingDefault={isCloudChat}
                    thinkingDefaultSelected={
                      effectiveThinkingSetting === 'default'
                    }
                    multiRepo={isMultiRepo}
                    childRepos={childRepos}
                    selectedRepoId={effectiveSelectedRepoId}
                    onSelectRepo={(repoId): void =>
                      setRepoOverride({ chatId: activeChatId, repoId })
                    }
                    directorySessionLocked={hasStartedSession}
                    askUserInteraction={askUserInteraction}
                    onOpenCode={onOpenCode}
                    ownerControlsEnabled={!sharedChat}
                    promptingEnabled={promptingEnabled}
                    olderFormatChat={olderFormatChat}
                    onCreateChat={(): void => createNewChat()}
                    lostShareId={lostShareId}
                  />
                </AgentCardHeaderActionContext.Provider>
              </ModelAccessRecoveryInteractionProvider>
            </PipelineRunReceiptHostProvider>
          </div>
        </VoiceModeViewHost>
      </Surface>
      {archiveCheck.dialog}
    </RemoteControlTranscriptReadProviders>
  );
}

interface RemoteControlStandaloneChatViewProps {
  sessionId: string;
  state: RemoteControlSessionShellState;
  target: Extract<RemoteControlSidebarTarget, { kind: 'standalone-chat' }>;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  hydrating: boolean;
  transcriptPending?: boolean;
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  pendingSend?: PendingStandaloneSend;
}

function RemoteControlStandaloneChatView({
  sessionId,
  state,
  target,
  visibleStatus,
  commandsDisabled,
  hydrating,
  transcriptPending = false,
  onSendCommand,
  pendingSend,
}: RemoteControlStandaloneChatViewProps): ReactNode {
  const queuedHeldOn = useQueuedHeldOn();
  const brand = useBrandOptional();
  const router = useRouter();
  const composerContainer = useRef<HTMLDivElement>(null);
  const gitHubStarPromptStore = useGitHubStarPromptStore();
  const targetChatId = target.standaloneChatId;
  const [overrideChat, setOverrideChat] = useState<{
    baseChatId: string;
    chatId: string;
  } | null>(null);
  const scopedOverrideChatId =
    overrideChat && overrideChat.baseChatId === targetChatId
      ? overrideChat.chatId
      : null;
  const resolvedChatId = scopedOverrideChatId ?? targetChatId;

  const messages = useMemo(
    () => selectStandaloneChatMessages(state.chatMessages, resolvedChatId),
    [state.chatMessages, resolvedChatId],
  );
  const [optimisticMessages, setOptimisticMessages] = useState<
    RemoteControlChatMessageView[]
  >([]);
  const [submittedPrompts, setSubmittedPrompts] = useState<
    ReadonlyMap<string, StandaloneSubmission>
  >(() => new Map());
  const trackedSubmissions = trackStandaloneSubmission(
    submittedPrompts,
    pendingSend,
    resolvedChatId,
    messages,
  );
  if (trackedSubmissions !== submittedPrompts)
    setSubmittedPrompts(trackedSubmissions);
  const [acceptedSends, setAcceptedSends] = useState<
    Array<{
      commandId: string;
      chatId: string;
      returned: RefusedStandaloneSend;
      optimisticIds: ReadonlySet<string>;
    }>
  >([]);
  const [refusedSends, setRefusedSends] = useState<
    readonly RefusedStandaloneSend[]
  >([]);
  const [sendFailure, setSendFailure] = useState<SendFailure | null>(null);
  const [reportedPendingSend, setReportedPendingSend] = useState<string | null>(
    null,
  );
  const activeOptimisticMessages = useMemo(
    () =>
      pruneOptimisticChatMessages(optimisticMessages, messages).filter(
        (message) => message.localChatId === resolvedChatId,
      ),
    [optimisticMessages, messages, resolvedChatId],
  );
  const visibleMessages = useMemo(
    () => mergeOptimisticChatMessages(messages, activeOptimisticMessages),
    [messages, activeOptimisticMessages],
  );
  const turnInFlight = hasInFlightTurn(visibleMessages);
  const standaloneChat = state.standaloneChats.find(
    (c) => c.localId === targetChatId,
  );
  const coworkSteer = useCoworkRunningTurnSend(
    state.standaloneChats.find((c) => c.localId === resolvedChatId),
  );
  const noteSteeredSend = useFirstSteerNoteArming();
  const standaloneChatsRef = useRef(state.standaloneChats);
  useLayoutEffect(() => {
    standaloneChatsRef.current = state.standaloneChats;
  }, [state.standaloneChats]);
  const sendsInFlightRef = useRef(0);
  const transcriptReads = useRemoteControlTranscriptReads();
  const ownerProjectId = standaloneChat?.projectLocalId;
  const transcriptReadHost = useStandaloneTranscriptReadHost(
    ownerProjectId,
    standaloneChat?.workEntryId ?? COWORK_HOME_WORKTREE_ID,
    resolvedChatId,
    transcriptReads.available,
    transcriptReads.v2Available,
    transcriptReads.epoch,
    standaloneChat?.archived === true,
  );
  const standaloneProjectLocalId = standaloneChat?.projectLocalId;
  const standaloneCapabilities = useWorkspaceCapabilities(
    standaloneProjectLocalId ?? '',
  );
  const canopyClient = useCanopyClient();
  const visualsEnabled =
    standaloneCapabilities.chatVisuals === true &&
    standaloneChat !== undefined &&
    standaloneChat.archived !== true;
  const visualWorktreeId =
    standaloneChat?.workEntryId ?? COWORK_HOME_WORKTREE_ID;
  const visualHost = useDirectChatVisualHost(
    canopyClient,
    visualsEnabled,
    standaloneProjectLocalId,
    visualWorktreeId,
    resolvedChatId,
  );
  const modsSkippedProjectId = standaloneChat?.projectLocalId;
  const modsSkippedWorktreeId =
    standaloneChat?.workEntryId ?? COWORK_HOME_WORKTREE_ID;
  const modsSkippedHost: ClaudeModsSkippedHost | null =
    modsSkippedProjectId && resolvedChatId
      ? {
          context: {
            projectId: modsSkippedProjectId,
            worktreeId: modsSkippedWorktreeId,
            chatId: resolvedChatId,
          },
        }
      : null;
  const chatTitle = standaloneChat?.title ?? 'Standalone chat';
  const questionChat = state.standaloneChats.find(
    (c) => c.localId === resolvedChatId,
  );
  const askUserInteraction = useRemoteControlAskUserQuestionInteraction({
    states: questionChat?.pendingQuestions,
    workspaceLocalId: questionChat?.projectLocalId,
    worktreeLocalId: questionChat?.workEntryId,
    chatId: resolvedChatId,
    disconnected: commandsDisabled,
    failedCommandErrors: state.failedCommandErrors,
    onSendCommand,
  });
  const standaloneQuestion = useRemoteControlComposerQuestion(
    askUserInteraction,
    {
      workspaceLocalId: questionChat?.projectLocalId,
      chatId: resolvedChatId,
      offline: commandsDisabled || questionChat === undefined,
    },
  );

  const { loading: chatHistoryLoading } = useChatHistory({
    sessionId,
    chatId: resolvedChatId ?? null,
    scope: 'standalone',
    projectLocalId: standaloneChat?.projectLocalId,
    hasCachedMessages: visibleMessages.length > 0,
    commandsDisabled,
    send: onSendCommand,
  });

  const isPhoneStandalone = useIsPhone();
  const singleSummary: RemoteControlChatSummaryEntity[] = [
    {
      localId: resolvedChatId,
      chatId: resolvedChatId,
      scope: 'standalone',
      title: chatTitle,
      customTitle: standaloneChat?.customTitle,
      description: standaloneChat?.description,
      lastMessageAt: messages.at(-1)?.occurredAt,
      active: true,
      providerType: standaloneChat?.providerType,
    },
  ];

  const [modelOverride, setModelOverride] = useState<{
    chatId: string;
    model: string;
    executionHarness?: AgentExecutionHarness;
    commandId?: string;
  } | null>(null);
  if (
    modelOverride &&
    (modelOverride.chatId !== targetChatId ||
      (isSameModelSelection(standaloneChat?.model, modelOverride.model) &&
        (modelOverride.executionHarness === undefined ||
          standaloneChat?.executionHarness ===
            modelOverride.executionHarness)) ||
      (modelOverride.commandId !== undefined &&
        state.failedCommandErrors[modelOverride.commandId] !== undefined))
  ) {
    setModelOverride(null);
  }
  const effectiveModel =
    modelOverride?.chatId === targetChatId
      ? modelOverride.model
      : standaloneChat?.model;
  const effectiveHarness =
    modelOverride?.chatId === targetChatId
      ? (modelOverride.executionHarness ?? standaloneChat?.executionHarness)
      : standaloneChat?.executionHarness;
  const handleSelectModel = (
    nextModel: string,
    executionHarness?: AgentExecutionHarness,
  ): Promise<boolean> => {
    const selection = {
      chatId: targetChatId,
      model: nextModel,
      executionHarness,
    };
    setModelOverride(selection);
    const rollback = (): false => {
      setModelOverride((current) => (current === selection ? null : current));
      return false;
    };
    const request = buildStandaloneChatSetModelRequest(
      state,
      resolvedChatId,
      nextModel,
      executionHarness,
    );
    if (!request) return Promise.resolve(rollback());
    return onSendCommand(request)
      .then(({ commandId, ok, error }) => {
        if (ok === false || error !== undefined) {
          rollback();
          throw new RemoteControlCommandFailure(
            error ?? 'The desktop could not change the model.',
          );
        }
        setModelOverride((current) =>
          current === selection ? { ...current, commandId } : current,
        );
        return true;
      })
      .catch((cause: unknown) => {
        rollback();
        throw cause;
      });
  };

  const draftKeyOf = useChatDraftKey();
  const targetDraftKey = draftKeyOf(targetChatId);
  const draftKey = draftKeyOf(resolvedChatId);
  const [composerDraft, setComposerDraft] = useState(() =>
    chatDraftText(draftKey),
  );
  const composerText = composerDraft.text;
  const updateComposerDraft = useCallback(
    (change: Partial<typeof composerDraft>): void =>
      setComposerDraft((current) => {
        const next = { ...current, ...change };
        return composerDraftContentEquals(current, next) ? current : next;
      }),
    [],
  );
  const setComposerText = useCallback(
    (text: string): void => updateComposerDraft({ text }),
    [updateComposerDraft],
  );
  const setComposerFileReferences = useCallback(
    (fileReferences: SerializedFileReference[]): void =>
      updateComposerDraft({ fileReferences }),
    [updateComposerDraft],
  );
  useEffect(() => {
    saveChatDraft(draftKey, composerDraft);
  }, [composerDraft, draftKey]);
  const failSend = (
    failure: SendFailure,
    optimisticIds: ReadonlySet<string>,
  ): void => {
    setSubmittedPrompts((current) => {
      const prompt = current.get(failure.chatId);
      if (!prompt || !optimisticIds.has(prompt.userMessageId)) return current;
      const next = new Map(current);
      next.delete(failure.chatId);
      return next;
    });
    setOptimisticMessages((current) =>
      current.filter((message) => !optimisticIds.has(message.localMessageId)),
    );
    setSendFailure(failure);
  };
  useEffect(() => {
    for (const { draftKey: key, send, uploads } of refusedSends) {
      keepReturnedSend(key, send);
      returnSentFiles(key, uploads);
    }
  }, [refusedSends]);
  if (acceptedSends.length > 0) {
    const settled = acceptedSends.filter(
      (send) =>
        state.failedCommandErrors[send.commandId] !== undefined ||
        state.completedCommandIds.includes(send.commandId),
    );
    if (settled.length > 0) {
      setAcceptedSends((current) =>
        current.filter((send) => !settled.includes(send)),
      );
      const refused = settled.filter(
        (send) => state.failedCommandErrors[send.commandId] !== undefined,
      );
      if (refused.length > 0)
        setRefusedSends(refused.map((send) => send.returned));
      for (const send of settled) {
        const error = state.failedCommandErrors[send.commandId];
        if (error === undefined) continue;
        failSend(
          {
            chatId: send.chatId,
            message: error,
            authored:
              state.failedCommandRefusals?.[send.commandId] !== undefined,
          },
          send.optimisticIds,
        );
      }
    }
  }
  const pendingSendError = pendingSend
    ? state.failedCommandErrors[pendingSend.commandId]
    : undefined;
  if (
    pendingSend &&
    pendingSendError !== undefined &&
    reportedPendingSend !== pendingSend.commandId
  ) {
    setReportedPendingSend(pendingSend.commandId);
    setSendFailure({
      chatId: pendingSend.chatId,
      message: pendingSendError,
      authored:
        state.failedCommandRefusals?.[pendingSend.commandId] !== undefined,
    });
  }
  const [standaloneThinking, setStandaloneThinking] =
    useState<ThinkingLevel>('off');
  const [standaloneFast, setStandaloneFast] = useState(false);
  const [standaloneThinkingTouched, setStandaloneThinkingTouched] =
    useState(false);
  const [standaloneFastTouched, setStandaloneFastTouched] = useState(false);
  const [openDraftKey, setOpenDraftKey] = useState(targetDraftKey);
  if (targetDraftKey !== openDraftKey) {
    setOpenDraftKey(targetDraftKey);
    setComposerDraft(chatDraftText(draftKey));
    setStandaloneThinking('off');
    setStandaloneFast(false);
    setStandaloneThinkingTouched(false);
    setStandaloneFastTouched(false);
  }

  const [queueError, setQueueError] = useState('');
  const queueTarget = useMemo(
    () =>
      standaloneChat?.projectLocalId && standaloneChat.workEntryId
        ? {
            projectId: standaloneChat.projectLocalId,
            worktreeId: standaloneChat.workEntryId,
            chatId: resolvedChatId,
          }
        : undefined,
    [standaloneChat, resolvedChatId],
  );
  const [queueEdit, setQueueEdit] = useState<{
    id: string;
    text: string;
  } | null>(null);
  const [queueEditAutoFocus, setQueueEditAutoFocus] = useState(true);
  const [queueEditPending, setQueueEditPending] = useState(false);
  const latestQueue = useRef({
    queueTarget,
    messages: standaloneChat?.queuedMessages,
  });
  useLayoutEffect(() => {
    latestQueue.current = {
      queueTarget,
      messages: standaloneChat?.queuedMessages,
    };
  }, [queueTarget, standaloneChat?.queuedMessages]);
  const queueEditOwner = useRef<{
    target: { projectId: string; worktreeId: string; chatId: string };
    id: string;
    text: string;
  } | null>(null);
  const [unsavedQueueEdits, setUnsavedQueueEdits] = useState<
    readonly UnsavedMessageEdit[]
  >([]);
  const queueEditEpoch = useRef(0);
  const queueEditBusy = useRef(false);
  const queueSender = useRef(onSendCommand);
  useEffect(() => {
    queueSender.current = onSendCommand;
  }, [onSendCommand]);
  useEffect(
    () => () => {
      queueEditEpoch.current += 1;
      queueEditBusy.current = false;
      setQueueEditPending(false);
      setQueueEdit(null);
      setUnsavedQueueEdits([]);
      const owner = queueEditOwner.current;
      queueEditOwner.current = null;
      if (owner)
        void queueSender
          .current({
            type: 'portal.chat.queue.set_edit_lock',
            payload: { ...owner.target, entryId: owner.id, locked: false },
          })
          .catch(() => undefined);
    },
    [queueTarget?.projectId, queueTarget?.worktreeId, resolvedChatId],
  );
  const sendQueueCommand = async (
    request: Parameters<typeof onSendCommand>[0],
  ): Promise<void> => {
    const result = await onSendCommand(request);
    if (
      result.error !== undefined ||
      result.ok === false ||
      (request.type === 'portal.chat.queue.set_edit_lock' &&
        typeof request.payload === 'object' &&
        request.payload !== null &&
        'locked' in request.payload &&
        request.payload.locked === true &&
        result.ok !== true)
    )
      throw new Error(
        result.error ?? 'This message is no longer available to edit.',
      );
  };
  const runQueueAction = (operation: () => Promise<void>): void => {
    setQueueError('');
    void operation().catch((error: unknown) =>
      setQueueError(
        error instanceof Error
          ? error.message
          : 'Could not update this message. Try again.',
      ),
    );
  };

  const beginQueueEdit = async (message: {
    id: string;
    text: string;
  }): Promise<void> => {
    if (!queueTarget || queueEditBusy.current || queueEditOwner.current) return;
    const initial = latestQueue.current.messages?.find(
      (row) => row.id === message.id,
    );
    if (
      !initial ||
      initial.editLocked ||
      (initial.hasAttachments && !initial.attachmentEditsPreservePayload)
    ) {
      throw new Error('This message is no longer available to edit.');
    }
    queueEditBusy.current = true;
    setQueueEditPending(true);
    let focusMoved = false;
    const onFocus = (): void => {
      focusMoved = true;
    };
    const document =
      composerContainer.current?.ownerDocument ?? globalThis.document;
    document.addEventListener('focusin', onFocus);
    const epoch = queueEditEpoch.current;
    try {
      try {
        await sendQueueCommand({
          type: 'portal.chat.queue.set_edit_lock',
          payload: { ...queueTarget, entryId: message.id, locked: true },
        });
      } catch (error) {
        if (epoch !== queueEditEpoch.current) return;
        throw error;
      }
      if (epoch !== queueEditEpoch.current) {
        await sendQueueCommand({
          type: 'portal.chat.queue.set_edit_lock',
          payload: { ...queueTarget, entryId: message.id, locked: false },
        });
        return;
      }
      const row = latestQueue.current.messages?.find(
        (candidate) => candidate.id === message.id,
      );
      if (!row || (row.hasAttachments && !row.attachmentEditsPreservePayload)) {
        await sendQueueCommand({
          type: 'portal.chat.queue.set_edit_lock',
          payload: { ...queueTarget, entryId: message.id, locked: false },
        });
        throw new Error('This message is no longer available to edit.');
      }
      queueEditOwner.current = {
        target: queueTarget,
        id: message.id,
        text: row.text,
      };
      setQueueEditAutoFocus(!focusMoved);
      setQueueError('');
      setQueueEdit({ id: message.id, text: row.text });
    } finally {
      document.removeEventListener('focusin', onFocus);
      if (epoch === queueEditEpoch.current) {
        queueEditBusy.current = false;
        setQueueEditPending(false);
      }
    }
  };
  const finishQueueEdit = async (text?: string): Promise<void> => {
    const owner = queueEditOwner.current;
    if (!owner || !queueEdit || queueEditBusy.current) return;
    queueEditBusy.current = true;
    try {
      await sendQueueCommand(
        text !== undefined
          ? {
              type: 'portal.chat.queue.edit',
              payload: {
                ...owner.target,
                entryId: owner.id,
                text,
              },
            }
          : {
              type: 'portal.chat.queue.set_edit_lock',
              payload: { ...owner.target, entryId: owner.id, locked: false },
            },
      );
      if (queueEditOwner.current === owner) {
        queueEditOwner.current = null;
        setQueueEdit(null);
      }
    } finally {
      queueEditBusy.current = false;
    }
  };

  const standaloneQueuedMessages = standaloneChat?.queuedMessages;
  const visibleStandaloneQueued = (standaloneQueuedMessages ?? []).filter(
    (queuedMessage) => queueEdit?.id !== queuedMessage.id,
  );
  const visibleStandaloneQueuedIds = visibleStandaloneQueued.map(
    (queuedMessage) => queuedMessage.id,
  );
  const memoryHeldStandalone = visibleStandaloneQueued.filter(
    (queuedMessage) => queuedMessage.waitingReason === 'memory',
  );
  const oldestMemoryHeld = memoryHeldStartRow(
    visibleStandaloneQueued,
    commandsDisabled,
  );
  const startOldestMemoryHeld =
    queueTarget && oldestMemoryHeld !== undefined
      ? (): void =>
          runQueueAction(() =>
            sendQueueCommand({
              type: 'portal.chat.queue.force',
              payload: { ...queueTarget, entryId: oldestMemoryHeld.id },
            }),
          )
      : undefined;
  const canReorderStandaloneQueue =
    !commandsDisabled &&
    queueTarget !== undefined &&
    standaloneCapabilities.chatQueueSteerAndMove === true &&
    queueEdit === null &&
    !queueEditPending &&
    !(standaloneQueuedMessages ?? []).some(
      (queuedMessage) => queuedMessage.editLocked === true,
    );
  const moveStandaloneQueuedEntry = (
    entryId: string,
    beforeEntryId: string | null | undefined,
  ): (() => void) | undefined => {
    if (beforeEntryId === undefined || !queueTarget) return undefined;
    return (): void =>
      runQueueAction(async () => {
        await canopyClient.command('chat.queue.move', {
          ...queueTarget,
          entryId,
          beforeEntryId,
        });
        await onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'overview', refresh: true },
        });
      });
  };
  const pairedStandalone = !isCloudLocalId(resolvedChatId);
  const standaloneQueueStall = queuedMessagesStall(
    standaloneQueuedMessages ?? [],
  );
  const standaloneQueueStallRow =
    standaloneQueueStall === undefined
      ? undefined
      : pairedStandalone
        ? hideCreditHeldForceAction(standaloneQueueStall.row)
        : standaloneQueueStall.row;
  const startStandaloneQueueNow =
    queueTarget &&
    !commandsDisabled &&
    standaloneQueueStallRow !== undefined &&
    queueEdit?.id !== standaloneQueueStallRow.id &&
    !(standaloneQueueStallRow.forceLocked ?? standaloneQueueStallRow.editLocked)
      ? (): void =>
          runQueueAction(() =>
            sendQueueCommand({
              type: 'portal.chat.queue.force',
              payload: { ...queueTarget, entryId: standaloneQueueStallRow.id },
            }),
          )
      : undefined;
  useEffect(() => {
    const owner = queueEditOwner.current;
    if (
      !queueEdit ||
      !owner ||
      !standaloneQueuedMessages ||
      standaloneQueuedMessages.some((row) => row.id === queueEdit.id)
    )
      return;
    queueEditOwner.current = null;
    setQueueEdit(null);
    setQueueError(MESSAGE_NO_LONGER_EDITABLE_NOTICE);
    if (queueEdit.text !== owner.text) {
      const recovered = { id: owner.id, text: queueEdit.text };
      setUnsavedQueueEdits((drafts) => [
        ...drafts.filter((draft) => draft.id !== recovered.id),
        recovered,
      ]);
    }
    void queueSender
      .current({
        type: 'portal.chat.queue.set_edit_lock',
        payload: { ...owner.target, entryId: owner.id, locked: false },
      })
      .catch(() => undefined);
  }, [queueEdit, standaloneQueuedMessages]);
  const editingQueuedMessage =
    queueEdit === null
      ? undefined
      : standaloneQueuedMessages?.find(
          (message) => message.id === queueEdit.id,
        );
  const queuedMessageEditor =
    queueEdit && editingQueuedMessage ? (
      <QueuedMessageComposer
        key={`queued-edit:${queueEdit.id}`}
        edit={{
          entryId: queueEdit.id,
          initialText: queueEdit.text,
          allowEmpty:
            editingQueuedMessage.hasAttachments === true &&
            editingQueuedMessage.attachmentEditsPreservePayload === true,
          autoFocus: queueEditAutoFocus,
          onTextChange: (text): void =>
            setQueueEdit({ id: queueEdit.id, text }),
          onSave: (text): void => runQueueAction(() => finishQueueEdit(text)),
          onCancel: (): void => runQueueAction(() => finishQueueEdit()),
        }}
      />
    ) : null;

  const handleSend = async (input?: {
    text: string;
    fileReferences: { displayPath: string; absolutePath: string }[];
    cloudAttachments?: RemoteControlChatCloudAttachmentRef[];
  }): Promise<void> => {
    const text = (input?.text ?? composerText).trim();
    if (
      (!text &&
        !input?.cloudAttachments?.length &&
        !input?.fileReferences?.length) ||
      !resolvedChatId
    )
      return;
    const signature = JSON.stringify({
      chatId: resolvedChatId,
      text,
      attachments: input?.cloudAttachments,
      fileReferences: input?.fileReferences,
      model: standaloneChat?.model,
      providerType: standaloneChat?.providerType,
      thinkingLevel: standaloneThinkingTouched ? standaloneThinking : undefined,
      fastMode: standaloneFastTouched ? standaloneFast : undefined,
    });
    const attachmentAttempt = input?.cloudAttachments?.length
      ? attachmentSendIdentity(
          ['cowork', resolvedChatId],
          signature,
          generateClientChatId,
        )
      : undefined;
    const userMessageId =
      attachmentAttempt?.userMessageId ?? generateClientChatId();
    const steerIntent = coworkSteer.intentForSend(
      standaloneChatsRef.current.find((c) => c.localId === resolvedChatId),
      sendsInFlightRef.current,
    );
    if (steerIntent !== undefined) noteSteeredSend(userMessageId);
    const request = buildStandaloneChatSendRequest(
      state,
      resolvedChatId,
      text,
      {
        userMessageId,
        ...(steerIntent === undefined ? {} : { steerIntent }),
        cloudAttachments: input?.cloudAttachments,
        fileReferences: input?.fileReferences,
        ...(standaloneThinkingTouched
          ? { thinkingLevel: standaloneThinking }
          : {}),
        ...(standaloneFastTouched &&
        resolveRemoteControlExecutionHarness(
          standaloneChat?.providerType,
          standaloneChat?.executionHarness,
        ) === 'codex'
          ? { fastMode: standaloneFast }
          : {}),
      },
    );
    if (!request) return;
    const sendChatId = resolvedChatId;
    const returned = {
      text: input?.text ?? composerText,
      fileReferences: input?.fileReferences ?? [],
    };
    const nowMs = Date.now();
    const optimisticTurn = turnInFlight
      ? []
      : createOptimisticRemoteControlTurn({
          scope: 'standalone',
          userMessageId,
          nowMs,
          localChatId: sendChatId,
          workspaceLocalId: standaloneChat?.projectLocalId,
          text,
        });
    const optimisticIds: ReadonlySet<string> = new Set(
      optimisticTurn.map((message) => message.localMessageId),
    );
    if (optimisticTurn.length > 0) {
      if (
        !messages.some(
          (message) => message.role === 'user' && !message.continuesTurn,
        )
      ) {
        setSubmittedPrompts((current) => {
          const next = new Map(current);
          for (const id of next.keys()) {
            if (!state.standaloneChats.some((chat) => chat.localId === id))
              next.delete(id);
          }
          next.set(sendChatId, {
            chatId: sendChatId,
            userMessageId,
            startedAt: nowMs,
          });
          return next;
        });
      }
      setOptimisticMessages((current) => [
        ...pruneOptimisticChatMessages(current, messages),
        ...optimisticTurn,
      ]);
    }
    setSendFailure(null);
    updateComposerDraft({ text: '', fileReferences: [] });
    let result: Awaited<ReturnType<typeof onSendCommand>>;
    sendsInFlightRef.current += 1;
    try {
      result = await onSendCommand(request);
      if (result.ok === false || result.error !== undefined) {
        throw sendResultError(result, GENERIC_SEND_FAILURE);
      }
    } catch (error) {
      failSend(
        {
          chatId: sendChatId,
          message: sendFailureMessage(error),
          authored: isAuthoredSendFailure(error),
        },
        optimisticIds,
      );
      keepReturnedSend(draftKey, returned);
      throw error;
    } finally {
      sendsInFlightRef.current -= 1;
    }
    if (attachmentAttempt)
      completeAttachmentSendIdentity(attachmentAttempt.key);
    void gitHubStarPromptStore?.getState().noteTurnSent();
    const commandId = result.commandId;
    const next = result.chatId;
    setAcceptedSends((current) => [
      ...current,
      {
        commandId,
        chatId: sendChatId,
        returned: {
          draftKey: next ? draftKeyOf(next) : draftKey,
          uploads: input?.cloudAttachments,
          send: returned,
        },
        optimisticIds,
      },
    ]);
    if (next && next !== resolvedChatId) {
      moveChatDraft(draftKey, draftKeyOf(next));
      setOverrideChat({ baseChatId: targetChatId, chatId: next });
    }
  };

  const handleStop = async (): Promise<void> => {
    if (!resolvedChatId) return;
    const request = buildStandaloneChatCancelRequest(state, resolvedChatId);
    if (!request) return;
    await onSendCommand(request);
  };

  const [voiceModeHost, setVoiceModeHost] = useState<HTMLElement | null>(null);
  const voiceModeComputerName =
    useSelectedDirectComputerClient().selection?.name;
  return (
    <FirstSteerNoteToggleProvider toggle={coworkSteer.toggle}>
      <RemoteControlTranscriptReadProviders
        host={transcriptReadHost}
        primaryContentReads={
          standaloneCapabilities.primaryContentReads === true
        }
      >
        <ChatMessageAttachmentInteractionProvider value={null}>
          <TranscriptFileLinkInteractionProvider value={null}>
            <Surface
              ref={setVoiceModeHost}
              as="section"
              variant="workspace-panel"
              className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
              data-testid="remote-control-panel-standalone-chat"
              data-chat-window
            >
              <VoiceModeViewHost
                element={voiceModeHost}
                title={chatTitle}
                computerName={voiceModeComputerName ?? null}
                renderProductMark={renderVoiceModeProductMark}
              >
                {isPhoneStandalone ? null : (
                  <ChatTabBar
                    summaries={singleSummary}
                    selectedChatId={resolvedChatId}
                    onSelect={() => {}}
                    onCreateNew={() => {}}
                    streamingChatIds={
                      turnInFlight ? new Set([resolvedChatId]) : undefined
                    }
                  />
                )}
                <ChatVisualHostProvider value={visualHost}>
                  <ClaudeModsSkippedHostProvider value={modsSkippedHost}>
                    <ChatTranscript
                      messages={visibleMessages}
                      submittedPrompt={trackedSubmissions.get(resolvedChatId)}
                      hydrating={hydrating}
                      turnInFlight={turnInFlight}
                      chatHistoryLoading={
                        transcriptPending || chatHistoryLoading
                      }
                      chatId={resolvedChatId}
                      waitingDelegationIds={
                        standaloneChat?.waitingDelegationIds
                      }
                      interaction={askUserInteraction}
                    />
                  </ClaudeModsSkippedHostProvider>
                </ChatVisualHostProvider>
                {((standaloneChat?.inputDelivery?.length ?? 0) > 0 ||
                  (standaloneChat?.queuedMessages?.length ?? 0) > 0 ||
                  queueError !== '' ||
                  unsavedQueueEdits.length > 0) && (
                  <fieldset
                    disabled={commandsDisabled || !queueTarget}
                    className="grid grid-cols-1 content-start max-h-[40vh] shrink-0 gap-3 overflow-y-auto px-4 py-2"
                    aria-label="Pending and queued messages"
                  >
                    {pairedStandalone &&
                      creditNoticeVisibility({
                        creditHeld:
                          standaloneQueuedMessages?.some(
                            (row) =>
                              row.retryBlockedReason === 'insufficient_credits',
                          ) === true,
                        noBillingSource: false,
                        aiCreditsBannerVisible: false,
                      }).queuedCreditNoticeVisible && (
                        <CreditsNotice
                          condition="queued_held"
                          heldUntilRetry={standaloneQueuedMessages?.some(
                            (row) => row.heldUntilRetry === true,
                          )}
                          owner={REMOTE_CONTROL_QUEUED_CREDITS_OWNER}
                          placement="composer"
                          purchase={REMOTE_CONTROL_QUEUED_CREDITS_PURCHASE}
                        />
                      )}
                    <RemoteControlDeliveryList
                      onError={setQueueError}
                      rows={standaloneChat?.inputDelivery ?? []}
                      target={queueTarget}
                      onFocusedRowRemoved={() => {
                        composerContainer.current
                          ?.querySelector<HTMLElement>(
                            '[contenteditable="true"], textarea',
                          )
                          ?.focus();
                      }}
                      send={sendQueueCommand}
                    />
                    <UnsavedMessageEdits
                      drafts={unsavedQueueEdits}
                      onDismiss={(draft) =>
                        setUnsavedQueueEdits((drafts) =>
                          drafts.filter((candidate) => candidate !== draft),
                        )
                      }
                      onRestore={(draft) => {
                        if (
                          resolvedChatId !== undefined &&
                          requestChatComposerText({
                            chatId: resolvedChatId,
                            text: draft.text,
                          })
                        )
                          setUnsavedQueueEdits((drafts) =>
                            drafts.filter((candidate) => candidate !== draft),
                          );
                      }}
                    />
                    {memoryHeldStandalone.length > 0 ? (
                      <MemoryHoldNotice
                        count={memoryHeldStandalone.length}
                        {...(startOldestMemoryHeld
                          ? { onStartNow: startOldestMemoryHeld }
                          : {})}
                      />
                    ) : null}
                    {standaloneQueueStall === undefined ? null : (
                      <QueuedMessagesStallNotice
                        stall={standaloneQueueStall.stall}
                        onStartNow={startStandaloneQueueNow}
                      />
                    )}
                    {visibleStandaloneQueued.map((queuedMessage, pos) => {
                      const message = pairedStandalone
                        ? hideCreditHeldForceAction(queuedMessage)
                        : queuedMessage;
                      const forceKind = queuedMessageForceKind(message);
                      const forceQueuedMessage =
                        queueTarget &&
                        !(message.forceLocked ?? message.editLocked)
                          ? () =>
                              runQueueAction(() =>
                                sendQueueCommand({
                                  type: 'portal.chat.queue.force',
                                  payload: {
                                    ...queueTarget,
                                    entryId: message.id,
                                  },
                                }),
                              )
                          : undefined;
                      const moves = canReorderStandaloneQueue
                        ? queuedEntryMoves(visibleStandaloneQueuedIds, pos)
                        : {
                            moveUpBeforeId: undefined,
                            moveDownBeforeId: undefined,
                          };
                      return (
                        <QueuedMessageBubble
                          key={message.id}
                          onMoveUp={moveStandaloneQueuedEntry(
                            message.id,
                            moves.moveUpBeforeId,
                          )}
                          onMoveDown={moveStandaloneQueuedEntry(
                            message.id,
                            moves.moveDownBeforeId,
                          )}
                          onEdit={
                            queueTarget &&
                            !queueEditPending &&
                            !queueEdit &&
                            !message.editLocked &&
                            (!message.hasAttachments ||
                              message.attachmentEditsPreservePayload === true)
                              ? () =>
                                  runQueueAction(() => beginQueueEdit(message))
                              : undefined
                          }
                          message={message}
                          steeringSupported={
                            standaloneChat?.steeringCapabilities?.steer === true
                          }
                          turnPhase={message.turnPhase}
                          heldOn={queuedHeldOn}
                          onCancel={() => {
                            if (queueTarget)
                              runQueueAction(() =>
                                sendQueueCommand({
                                  type: 'portal.chat.queue.cancel',
                                  payload: {
                                    ...queueTarget,
                                    entryId: message.id,
                                  },
                                }),
                              );
                          }}
                          onSteer={
                            queueTarget &&
                            standaloneChat?.steeringCapabilities?.steer &&
                            message.canSteer === true &&
                            !message.editLocked
                              ? () =>
                                  runQueueAction(() =>
                                    sendQueueCommand({
                                      type: 'portal.chat.queue.steer',
                                      payload: {
                                        ...queueTarget,
                                        entryId: message.id,
                                      },
                                    }),
                                  )
                              : undefined
                          }
                          onRetry={
                            forceKind === 'retry'
                              ? forceQueuedMessage
                              : undefined
                          }
                          onForce={
                            forceKind === 'interrupt'
                              ? forceQueuedMessage
                              : undefined
                          }
                          onRunNow={
                            forceKind === 'run-now'
                              ? forceQueuedMessage
                              : undefined
                          }
                          onStartNow={
                            forceKind === 'start-now'
                              ? forceQueuedMessage
                              : undefined
                          }
                        />
                      );
                    })}
                    <ErrorBanner
                      errorSource="portal-standalone-chat-queue"
                      className=""
                      error={queueError}
                      onDismiss={(): void => setQueueError('')}
                    />
                  </fieldset>
                )}
                {transcriptPending && visibleMessages.length > 0 ? (
                  <TranscriptPendingNotice />
                ) : null}
                {sendFailure &&
                (sendFailure.chatId === resolvedChatId ||
                  sendFailure.chatId === targetChatId) ? (
                  <div className="shrink-0 px-4 pb-2">
                    <SendFailureNotice
                      message={sendFailure.message}
                      authored={sendFailure.authored === true}
                      onDismiss={(): void => setSendFailure(null)}
                    />
                  </div>
                ) : null}
                <QueuedEditComposerSlot editor={queuedMessageEditor}>
                  <div ref={composerContainer} className="shrink-0 px-4">
                    <ClaudeConnectorNotice
                      chatKey={JSON.stringify([
                        standaloneChat?.projectLocalId,
                        standaloneChat?.workEntryId ?? COWORK_HOME_WORKTREE_ID,
                        resolvedChatId,
                      ])}
                      availability={
                        standaloneChat?.providerType === 'claude'
                          ? standaloneChat.claudeConnectorAvailability
                          : undefined
                      }
                      appName={brand?.displayName ?? 'the app'}
                      onManageConnections={(): void =>
                        router.push(customizeManagementPath('mcp'))
                      }
                    />
                    <ChatInput
                      key={targetDraftKey}
                      draftKey={draftKey}
                      question={standaloneQuestion}
                      cloudAttachmentChatId={resolvedChatId}
                      insertChatId={resolvedChatId}
                      voiceModeChatId={
                        standaloneChat ? resolvedChatId : undefined
                      }
                      composerText={composerText}
                      initialText={composerText}
                      initialFileReferences={composerDraft.fileReferences}
                      setComposerText={setComposerText}
                      onFileReferencesChange={setComposerFileReferences}
                      commandsDisabled={commandsDisabled}
                      turnInFlight={turnInFlight}
                      runningTurnSendMode={coworkSteer.mode}
                      settingApplication={standaloneChat?.settingApplication}
                      turnSettings={standaloneChat?.turnSettings}
                      visibleStatus={visibleStatus}
                      onSend={handleSend}
                      sendBlocked={modelOverride !== null}
                      onStop={handleStop}
                      sessionId={
                        standaloneChat?.projectLocalId &&
                        isCloudLocalId(standaloneChat.projectLocalId)
                          ? sessionId
                          : undefined
                      }
                      workspaceLocalId={standaloneChat?.projectLocalId}
                      worktreeLocalId={
                        standaloneChat?.workEntryId ?? COWORK_HOME_WORKTREE_ID
                      }
                      standaloneInventoryChatId={
                        standaloneChat?.workEntryId ? resolvedChatId : undefined
                      }
                      providerType={standaloneChat?.providerType}
                      usage={
                        state.standaloneChats.find(
                          (chat) => chat.localId === resolvedChatId,
                        )?.usage
                      }
                      modelLabel={standaloneChat?.modelLabel}
                      model={effectiveModel}
                      availableModels={standaloneChat?.availableModels}
                      providerAvailability={
                        standaloneChat?.providerAvailability
                      }
                      capturedHarness={effectiveHarness}
                      modelHarnessLocked={standaloneChat?.modelHarnessLocked}
                      pluginSelections={standaloneChat?.pluginSelectionsDetail}
                      onChangePluginSelections={
                        standaloneChat?.projectLocalId &&
                        standaloneChat.pluginSelectionsDetail &&
                        standaloneCapabilities.deferredPluginPolicy === true &&
                        !commandsDisabled
                          ? (selections, base): Promise<void> =>
                              withPickerRefusal(
                                saveRemoteControlStandalonePluginSelections(
                                  onSendCommand,
                                  {
                                    projectLocalId:
                                      standaloneChat.projectLocalId,
                                    chatId: resolvedChatId,
                                    selections,
                                    ...pickerBase(base),
                                  },
                                ),
                              )
                          : undefined
                      }
                      deferredPluginPolicy={
                        standaloneCapabilities.deferredPluginPolicy === true &&
                        typeof standaloneChat?.deferredToolsAllowed ===
                          'boolean' &&
                        standaloneProjectLocalId &&
                        !commandsDisabled &&
                        ['claude', 'codex', 'copilot'].includes(
                          standaloneChat.executionHarness ??
                            standaloneChat.providerType ??
                            '',
                        )
                          ? {
                              key: JSON.stringify([
                                standaloneChat.projectLocalId,
                                resolvedChatId,
                              ]),
                              allowed: standaloneChat.deferredToolsAllowed,
                              save: (
                                selections,
                                allowed,
                                base,
                              ): Promise<void> =>
                                withPickerRefusal(
                                  saveRemoteControlDeferredPluginPolicy(
                                    onSendCommand,
                                    {
                                      kind: 'standalone',
                                      projectLocalId: standaloneProjectLocalId,
                                      chatId: resolvedChatId,
                                      selections,
                                      ...pickerBase(base),
                                      deferredToolsAllowed: allowed,
                                    },
                                  ),
                                ),
                            }
                          : undefined
                      }
                      onSelectModel={handleSelectModel}
                      canUsePlanMode={false}
                      thinkingLevel={standaloneThinking}
                      onCycleThinking={(next): void => {
                        setStandaloneThinkingTouched(true);
                        setStandaloneThinking(
                          next === 'default' ? 'off' : next,
                        );
                      }}
                      fastMode={standaloneFast}
                      onFastModeChange={(next): void => {
                        setStandaloneFastTouched(true);
                        setStandaloneFast(next);
                      }}
                    />
                  </div>
                </QueuedEditComposerSlot>
              </VoiceModeViewHost>
            </Surface>
          </TranscriptFileLinkInteractionProvider>
        </ChatMessageAttachmentInteractionProvider>
      </RemoteControlTranscriptReadProviders>
    </FirstSteerNoteToggleProvider>
  );
}

export interface ChatTranscriptProps {
  submittedPrompt?: StandaloneSubmission;
  messages: RemoteControlChatMessageView[];
  hydrating: boolean;
  turnInFlight: boolean;
  chatHistoryLoading?: boolean;
  waitingDelegationIds?: readonly string[];
  chatId?: string | null;
  interaction?: AskUserQuestionInteraction | null;
}

export function memoryHeldStartRow(
  rows: readonly RemoteControlQueuedMessage[],
  commandsDisabled: boolean,
): RemoteControlQueuedMessage | undefined {
  if (commandsDisabled) return undefined;
  const oldest = rows.find((row) => row.waitingReason === 'memory');
  if (
    oldest === undefined ||
    (oldest.forceLocked ?? oldest.editLocked) === true
  )
    return undefined;
  return oldest;
}

export function redundantWakeTimerIds(
  messages: readonly RemoteControlChatMessage[],
  turns: readonly RemoteControlChatTurnGroup[],
): ReadonlySet<string> {
  const timerIds = new Set(
    messages
      .filter((message) =>
        (message.parts ?? []).some((part) => part.kind === 'turn_timer'),
      )
      .map((message) => message.messageId),
  );
  const hidden = new Set<string>();
  for (const turn of turns) {
    if (turn.wake === undefined) continue;
    const timers = (
      turn.expandedMessageIds ?? [
        ...turn.intermediateMessageIds,
        ...turn.finalMessageIds,
      ]
    ).filter((id) => timerIds.has(id));
    if (timers.length > 1 && timers.includes(turn.userMessageId)) {
      hidden.add(turn.userMessageId);
    }
  }
  return hidden;
}

export function wakeStampsAfterReply(
  messages: readonly RemoteControlChatMessage[],
  turns: readonly RemoteControlChatTurnGroup[],
  hidden: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const position = new Map(
    messages.map((message, index) => [message.messageId, index]),
  );
  const timerIds = new Set(
    messages
      .filter((message) =>
        (message.parts ?? []).some((part) => part.kind === 'turn_timer'),
      )
      .map((message) => message.messageId),
  );
  const after = new Map<string, string>();
  for (const turn of turns) {
    if (turn.wake === undefined || hidden.has(turn.userMessageId)) continue;
    const headAt = position.get(turn.userMessageId);
    if (headAt === undefined) continue;
    let last: string | undefined;
    let lastAt = headAt;
    for (const id of turn.expandedMessageIds ?? [
      ...turn.intermediateMessageIds,
      ...turn.finalMessageIds,
    ]) {
      const at = position.get(id);
      if (at !== undefined && at > lastAt && !timerIds.has(id)) {
        last = id;
        lastAt = at;
      }
    }
    if (last !== undefined) after.set(last, turn.userMessageId);
  }
  return after;
}

export const ChatTranscript = memo(function ChatTranscript({
  messages,
  submittedPrompt,
  hydrating,
  turnInFlight,
  chatHistoryLoading = false,
  chatId = null,
  waitingDelegationIds,
  interaction = null,
}: ChatTranscriptProps): ReactNode {
  const brand = useBrandOptional();
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { neutralMessages, interruptedRefusals } = useMemo(() => {
    const refusals = createCreditRefusalScan();
    const neutral = messages.map((message) => {
      const projected = viewToRemoteControlChatMessage(message);
      refusals.visit(projected);
      return projected;
    });
    return { neutralMessages: neutral, interruptedRefusals: refusals.ids() };
  }, [messages]);
  const renderedMessages = useMemo(
    () =>
      messages.filter(
        (message) =>
          !(
            message.role === 'assistant' &&
            (message.status === 'pending' || message.status === 'streaming') &&
            !message.content &&
            (!Array.isArray(message.parts) || message.parts.length === 0)
          ),
      ),
    [messages],
  );

  const outputlessResumes = useMemo(
    () => outputlessProjectedAutoResumes(neutralMessages, turnInFlight),
    [neutralMessages, turnInFlight],
  );
  const automaticResumes = useMemo(
    () => automaticProjectedResumes(neutralMessages),
    [neutralMessages],
  );
  const neutralRendered = useMemo(
    () => renderedMessages.map(viewToRemoteControlChatMessage),
    [renderedMessages],
  );
  const renderedTurns = useMemo(
    () =>
      computeIncrementalTurnGroups(
        chatId ?? neutralRendered[0]?.chatId ?? '',
        neutralRendered,
        createEmptyTurnGroupCache(),
        turnInFlight,
      ),
    [chatId, neutralRendered, turnInFlight],
  );
  const messagesById = useMemo(() => {
    const byId: Record<string, RemoteControlChatMessage> = Object.create(null);
    for (const row of neutralRendered) byId[row.messageId] = row;
    return byId;
  }, [neutralRendered]);
  const firstRun = useMemo(
    () =>
      firstTurnHeader(
        renderedTurns,
        messagesById,
        submittedPrompt,
        turnInFlight,
      ),
    [renderedTurns, messagesById, submittedPrompt, turnInFlight],
  );
  const hiddenWakeStamps = useMemo(
    () => redundantWakeTimerIds(neutralRendered, renderedTurns),
    [neutralRendered, renderedTurns],
  );
  const wakeStampPlacement = useMemo(() => {
    const after = wakeStampsAfterReply(
      neutralRendered,
      renderedTurns,
      hiddenWakeStamps,
    );
    const byId = new Map(
      renderedMessages.map((message) => [message.localMessageId, message]),
    );
    return {
      deferred: new Set(after.values()),
      after: new Map(
        Array.from(after, ([replyId, wakeId]) => [replyId, byId.get(wakeId)]),
      ),
    };
  }, [neutralRendered, renderedTurns, hiddenWakeStamps, renderedMessages]);
  const artifactSlots = useMemo(() => {
    const slots = new Map<
      string,
      {
        messages: RemoteControlChatMessage[];
        before: boolean;
        receipts: readonly AgentArtifactReceiptV1[];
        turnId: string;
        complete: boolean;
        latest: boolean;
      }
    >();
    const turns = renderedTurns;
    for (const [index, turn] of turns.entries()) {
      const turnMessages = (
        turn.expandedMessageIds ?? [
          ...turn.intermediateMessageIds,
          ...turn.finalMessageIds,
        ]
      ).flatMap((id) => {
        const message = messagesById[id];
        return message ? [message] : [];
      });
      const last = turnMessages[turnMessages.length - 1];
      if (!last) continue;
      const before =
        last.text.trim().length === 0 &&
        (last.parts?.length ?? 0) > 0 &&
        last.parts?.every((part) => part.kind === 'turn_timer') === true;
      slots.set(last.messageId, {
        messages: turnMessages,
        before,
        receipts: collectTurnAgentArtifacts(turnMessages),
        turnId: turn.userMessageId,
        complete: turn.complete === true,
        latest: index === turns.length - 1,
      });
    }
    const placement = placeAgentActivity(
      Object.fromEntries(
        Array.from(slots, ([id, slot]) => [id, slot.receipts]),
      ),
      Array.from(slots.keys()),
      NO_LIVE_RUNS,
    );
    for (const [id, slot] of slots) {
      slot.receipts = placement.byTurn[id] ?? slot.receipts;
    }
    return slots;
  }, [messagesById, renderedTurns]);
  const agentSentRows = useMemo(() => {
    const neutralById = new Map(
      neutralRendered.map((message) => [message.messageId, message]),
    );
    const rows: (ChatAgentSentRunMessage | null)[] = [];
    const pushRows = (message: RemoteControlChatMessageView): void => {
      const slot = artifactSlots.get(message.localMessageId);
      const slotDraws =
        slot !== undefined && slot.messages.some((m) => m.role !== 'user');
      if (slotDraws && slot.before) rows.push(null);
      if (!hiddenWakeStamps.has(message.localMessageId)) {
        const neutral = neutralById.get(message.localMessageId);
        rows.push(
          neutral?.role === 'user' ? chatAgentSentRunMessage(neutral) : null,
        );
      }
      if (slotDraws && !slot.before) rows.push(null);
    };
    for (const message of renderedMessages) {
      if (wakeStampPlacement.deferred.has(message.localMessageId)) continue;
      pushRows(message);
      const wakeAfter = wakeStampPlacement.after.get(message.localMessageId);
      if (wakeAfter !== undefined) pushRows(wakeAfter);
    }
    return rows;
  }, [
    neutralRendered,
    renderedMessages,
    artifactSlots,
    hiddenWakeStamps,
    wakeStampPlacement,
  ]);
  const renderTranscriptRow = (
    message: RemoteControlChatMessageView,
  ): ReactNode => {
    const slot = artifactSlots.get(message.localMessageId);
    const files = slot ? (
      <TurnFiles
        messages={slot.messages}
        turnId={slot.turnId}
        complete={slot.complete}
        latest={slot.latest}
      />
    ) : null;
    return (
      <Fragment key={`${message.localChatId}-${message.localMessageId}`}>
        {slot?.before ? (
          <>
            <TurnAgentArtifacts
              messages={slot.messages}
              receipts={slot.receipts}
            />
            {files}
          </>
        ) : null}
        {hiddenWakeStamps.has(message.localMessageId) ||
        (firstRun?.live &&
          firstRun.timerId === message.localMessageId) ? null : (
          <ChatMessageRenderer
            message={message}
            turnTimerOutcomeInHeader={
              firstRun?.timerId === message.localMessageId
            }
            outputlessAutoResume={outputlessResumes.has(message.localMessageId)}
            waitingDelegationIds={waitingDelegationIds}
            interaction={interaction}
          />
        )}
        {slot && !slot.before ? (
          <>
            <TurnAgentArtifacts
              messages={slot.messages}
              receipts={slot.receipts}
            />
            {files}
          </>
        ) : null}
      </Fragment>
    );
  };

  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  const BOTTOM_THRESHOLD_PX = 48;

  const handleTranscriptScroll = useCallback((): void => {
    const node = scrollRef.current;
    if (!node) return;
    const distanceFromBottom =
      node.scrollHeight - node.scrollTop - node.clientHeight;
    setPinnedToBottom(distanceFromBottom <= BOTTOM_THRESHOLD_PX);
  }, []);

  const scrollToBottom = useCallback((): void => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    setPinnedToBottom(true);
  }, []);

  const lastUserMessageId = ((): string | null => {
    for (let index = renderedMessages.length - 1; index >= 0; index -= 1) {
      const message = renderedMessages[index];
      if (message?.role === 'user') {
        return message.localMessageId;
      }
    }
    return null;
  })();

  const [armedChatId, setArmedChatId] = useState(chatId);
  const [armedUserMessageId, setArmedUserMessageId] =
    useState(lastUserMessageId);
  if (armedChatId !== chatId) {
    setArmedChatId(chatId);
    setArmedUserMessageId(lastUserMessageId);
    setPinnedToBottom(true);
  } else if (armedUserMessageId !== lastUserMessageId) {
    setArmedUserMessageId(lastUserMessageId);
    if (lastUserMessageId !== null) {
      setPinnedToBottom(true);
    }
  }

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (!pinnedToBottom) return;
    node.scrollTop = node.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderedMessages.length, turnInFlight, chatId, lastUserMessageId]);

  const showScrollToBottom = !pinnedToBottom && renderedMessages.length > 0;

  const transcript = (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={handleTranscriptScroll}
        className="absolute inset-0 overflow-y-auto overflow-x-hidden px-4 py-2"
        data-testid="remote-control-chat-transcript"
        data-pinned-to-bottom={pinnedToBottom ? 'true' : 'false'}
      >
        {messages.length === 0 && !turnInFlight ? (
          <div className="flex h-full items-center justify-center p-6">
            {chatHistoryLoading ? (
              <div data-testid="remote-control-chat-transcript-loading">
                <DelayedLoadingPlaceholder slowNote="Still loading conversation…">
                  <CenteredLoadingSpinner />
                </DelayedLoadingPlaceholder>
              </div>
            ) : hydrating ? (
              <Surface variant="subtle">
                <div className="px-4 py-3 text-s fg-secondary">
                  {`Syncing chat from ${brandDisplayName}...`}
                </div>
              </Surface>
            ) : (
              <ChatEmptyState />
            )}
          </div>
        ) : (
          <Stack gap="inline" className="mx-auto">
            <AgentArtifactTileHostProvider host={LEGACY_ARTIFACT_HOST}>
              <AgentSentRunsProvider
                rows={agentSentRows}
                messageText={chatAgentSentRunText}
              >
                {renderedMessages.flatMap((message) => {
                  if (wakeStampPlacement.deferred.has(message.localMessageId)) {
                    return [];
                  }
                  if (firstRun?.prompt.messageId === message.localMessageId) {
                    return [
                      renderTranscriptRow(message),
                      <TurnWorkHeader
                        key={`first-run-${firstRun.prompt.chatId}-${firstRun.runId ?? 'initial'}`}
                        {...firstRun.timer}
                        live={firstRun.live}
                        completionStatus={firstRun.completionStatus}
                        starting={firstRun.starting}
                        dataTestId={
                          firstRun.starting
                            ? 'turn-starting-status'
                            : 'turn-work-header'
                        }
                      />,
                    ];
                  }
                  const wakeAfter = wakeStampPlacement.after.get(
                    message.localMessageId,
                  );
                  return wakeAfter === undefined
                    ? [renderTranscriptRow(message)]
                    : [
                        renderTranscriptRow(message),
                        renderTranscriptRow(wakeAfter),
                      ];
                })}
              </AgentSentRunsProvider>
            </AgentArtifactTileHostProvider>
            {!firstRun?.live &&
            turnInFlight &&
            !hasLiveStreamingTimer(renderedMessages) ? (
              <TurnTimer isStreaming />
            ) : null}
          </Stack>
        )}
      </div>
      {showScrollToBottom ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <ScrollToBottomButton
            onClick={scrollToBottom}
            ariaLabel="Scroll to latest message"
            dataTestId="remote-control-chat-scroll-to-bottom"
          />
        </div>
      ) : null}
    </div>
  );
  return (
    <StreamingTranscript
      id={chatId ?? ''}
      hasContent={renderedMessages.length > 0}
    >
      <InterruptedCreditRefusalsProvider ids={interruptedRefusals}>
        <AutomaticResumesProvider ids={automaticResumes}>
          {transcript}
        </AutomaticResumesProvider>
      </InterruptedCreditRefusalsProvider>
    </StreamingTranscript>
  );
});
