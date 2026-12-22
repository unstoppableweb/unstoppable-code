'use client';
import { useRouter } from 'next/navigation';
import { customizeManagementPath } from '@/lib/marketplace/marketplace-params';

import { outputlessProjectedAutoResumes } from '@canopy/ui-shared/components/chat';
import { resumeFailureUserIndex } from '@canopy/protocol/session-recovery';
import {
  ComposerNoticeRank,
  InterruptedCreditRefusalsProvider,
  SessionResumeNotice,
} from '@canopy/ui-shared/components';
import { carriedComposerDrafts } from '@/lib/remote-control/composer-draft-cache';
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
import { viewToRemoteControlChatMessage } from '@/lib/canopy-client/remote-control-chat-validation';

// Native anchors also work in standalone/shared transcript hosts without a router.
// The Portal has no live Agent activity section, so no run is placed in one.
const NO_LIVE_RUNS: ReadonlySet<string> = new Set();

const LEGACY_ARTIFACT_HOST: AgentArtifactTileHost = {
  resolveAction: webAgentArtifactAction,
};

import {
  ChatVisualHostProvider,
  useGitHubStarPromptStore,
} from '@canopy/ui-app';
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
  saveRemoteControlStandalonePluginSelections,
  saveRemoteControlDeferredPluginPolicy,
  buildRemoteControlChatSetThinkingLevelCommand,
} from '@/lib/remote-control/state-mutation-service';
import {
  Stack,
  ScrollToBottomButton,
  TurnWorkHeader,
  isStartingTurnOutput,
  QueuedMessageBubble,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  MESSAGE_NO_LONGER_EDITABLE_NOTICE,
  StreamingTranscript,
  UnsavedMessageEdits,
  useIsPhone,
  type UnsavedMessageEdit,
  ErrorBanner,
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
  isCreditHeldQueuedMessage,
  queuedMessageForceKind,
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

/**
 * A held queued message's notice. The paired desktop's composer offers
 * provider choice, so the Portal's only says the message is saved and offers
 * no purchase; the owner is the personal default, as before (CAN-6860).
 */
const REMOTE_CONTROL_QUEUED_CREDITS_OWNER: CreditsNoticeOwner = {
  kind: 'personal',
};
const REMOTE_CONTROL_QUEUED_CREDITS_PURCHASE: CreditsNoticePurchase = {
  kind: 'elsewhere',
};

/** The product mark in voice mode's view and bar, for a chat with no Bot. */
function renderVoiceModeProductMark(size: number): ReactNode {
  return <BrandLogo size={size} aria-hidden />;
}

/** Fence primary bodies without remounting the transcript or collapsing cards. */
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
      // A core read target, not a Portal command target.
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
  /**
   * The scope's `primaryContentReads` capability. Only it lets a primary
   * tool output read its full body; `host.v2Available` speaks for delegate
   * block reads alone (CAN-7432).
   */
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

/**
 * A live Cowork chat's delegate reads, on the scope its history uses: the
 * project and its Work Entry, or the Cowork home (CAN-7432). An archived
 * standalone chat has none: its archive is not read on direct Remote Control.
 * Kept stable independently of mutable shell projections.
 */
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
  return isCreditHeldQueuedMessage(message)
    ? { ...message, forceLocked: true }
    : message;
}

/** Explain a transcript-scoped command gate without covering cached history. */
function TranscriptPendingNotice(): ReactNode {
  return (
    <div className="px-4">
      <RemoteControlProgressStatus testId="remote-control-chat-transcript-pending">
        Loading conversation…
      </RemoteControlProgressStatus>
    </div>
  );
}

/** A send the connected desktop rejected, shown above that chat's composer. */
interface SendFailure {
  chatId: string;
  message: string;
  /** The desktop's own sentence for a stable refusal (CAN-6701). */
  authored?: boolean;
}

function generateClientChatId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/**
 * Stable, order-independent fingerprint of a plugin-selection set (CAN-1219),
 * used to clear the optimistic override once the projected detail catches up.
 */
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

/**
 * Whether the projection confirms a legacy Fast or Regular command. Hosts that
 * project the exact speed are compared by speed, because Ultra fast also
 * projects `fastMode: false`; older hosts keep the boolean comparison.
 */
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

interface RemoteControlChatViewProps {
  failureRetrySupported?: boolean;
  sessionId: string;
  state: RemoteControlSessionShellState;
  target: RemoteControlSidebarTarget;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  hydrating: boolean;
  /** True while the selected cloud chat's stage-two transcript is unresolved. */
  transcriptPending?: boolean;
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  effectiveWorktreeChatId?: string;
  /** True when a bound panel pane owns `effectiveWorktreeChatId` (CAN-2519). */
  chatIdIsBound?: boolean;
  selectedWorktreeChat?: { worktreeLocalId: string; chatId: string };
  onSelectedChatIdChange?: ChatSelectionChangeHandler;
  /**
   * Suppress the in-panel chat tab strip. When each chat owns its own panel
   * (CAN-2519) the PANEL tab strip already lists the chats, exactly as on
   * desktop; rendering this one too stacked a second tab row beneath it.
   */
  hideChatTabBar?: boolean;
  /**
   * Publishes this view's new-chat action to the host, so a control OUTSIDE
   * the transcript column can reach the very same optimistic-create flow the
   * tab strip's `+` calls.
   *
   * It exists because the phone hides the strip at one chat, which takes the
   * only creation path with it; the mobile top bar's trailing slot takes it
   * over. Publishing the existing handler rather than giving the top bar its
   * own implementation is the whole point: `handleCreateNewChat` mints the
   * command id, seeds the optimistic placeholder tab, writes the persisted
   * selection, and registers the rollback, and a second copy of that would
   * drift the moment either changed. Called with `null` on unmount.
   */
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
  /**
   * The New Task send that created this Cowork chat. The shell opens the chat
   * as soon as it syncs, which can be before the desktop finishes the send, so
   * the chat view reports a late rejection of that send.
   */
  pendingStandaloneSend?: { chatId: string; commandId: string };
}

interface BufferedFirstChatSend {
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
  ).then(() =>
    buffered.rejectDelivery?.(new AttachmentSendDiscardedError(reason)),
  );
}

interface PendingFirstSend {
  workspaceLocalId: string;
  worktreeLocalId: string;
  userMessageId: string;
  selectedChatId: string;
  buffered: BufferedFirstChatSend[];
  stopRequested: boolean;
  optimisticLocalId?: string;
  commandId?: string;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  adopting: boolean;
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
  /** True when a bound panel pane owns `effectiveChatId` (CAN-2519). */
  chatIdIsBound?: boolean;
  shellSelectedChat?: { worktreeLocalId: string; chatId: string };
  onSelectedChatIdChange?: ChatSelectionChangeHandler;
  hideChatTabBar?: boolean;
  /**
   * Publishes this view's new-chat action to the host, so a control OUTSIDE
   * the transcript column can reach the very same optimistic-create flow the
   * tab strip's `+` calls.
   *
   * It exists because the phone hides the strip at one chat, which takes the
   * only creation path with it; the mobile top bar's trailing slot takes it
   * over. Publishing the existing handler rather than giving the top bar its
   * own implementation is the whole point: `handleCreateNewChat` mints the
   * command id, seeds the optimistic placeholder tab, writes the persisted
   * selection, and registers the rollback, and a second copy of that would
   * drift the moment either changed. Called with `null` on unmount.
   */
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
  // Discarded first sends delete their attachments over the web core when it
  // is connected (CAN-6108); a ref, so a new connection reruns no cleanup.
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
  // Pipeline run cards in this worktree's turns read its runs from session
  // state and cancel through the Portal command path.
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

  // CAN-1233: the `+` tab button optimistically creates a new chat. The browser
  // mints the chat id, selects it, and fires `portal.chat.create_tab`; the
  // desktop appends the empty tab and re-projects it. Until that projected
  // summary arrives, hold the id here and synthesize a placeholder tab so the
  // new tab renders and stays selected (otherwise the restore block below would
  // clobber the selection, since the id is not yet in the projected summaries).
  const [pendingNewChats, setPendingNewChats] = useState<
    Array<{
      chatId: string;
      worktreeLocalId: string;
      createdAt: string;
    }>
  >([]);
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
  // Only honor optimistic tabs for the worktree they were created in. This
  // component is intentionally not re-keyed on `worktreeLocalId` (CAN-1225), so
  // a stored pending id must not leak a phantom "New chat" tab into a different
  // worktree after a mid-create switch.
  const livePendingNewChats = useMemo(
    () =>
      pendingNewChats.filter(
        (pending) =>
          pending.worktreeLocalId === worktreeLocalId &&
          !summaries.some((summary) => summary.chatId === pending.chatId),
      ),
    [pendingNewChats, summaries, worktreeLocalId],
  );
  // Drop entries once their projected summary lands (the tab is now real), or
  // when they no longer belong to the visible worktree. The rendered tab list
  // already uses `livePendingNewChats`; this effect commits the matching state
  // and ref cleanup while it can still observe the removed ids.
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

  // Optimistically-closed chat tabs (the tab close button). The close round-trips
  // to the desktop, which archives/discards the tab and emits a `chat_summary`
  // removal delta; until that delta evicts the projected summary we hide the tab
  // locally so the click feels instant. Scoped by worktree (this component is not
  // re-keyed on `worktreeLocalId`, CAN-1225) so a close in one worktree cannot
  // hide a same-id tab elsewhere.
  const [closedChats, setClosedChats] = useState<
    { chatId: string; worktreeLocalId: string }[]
  >([]);
  // Drop a closed entry once its projected summary is gone for the current
  // worktree (the removal delta landed), so a later same-id chat is never
  // wrongly hidden. Render-phase, guarded so it cannot loop. Computed as a plain
  // value (not a state-updater closure) so it never reads as a mutation of the
  // memoized `summaries`.
  const liveClosedChats = closedChats.filter(
    (c) =>
      c.worktreeLocalId !== worktreeLocalId ||
      summaries.some((s) => s.chatId === c.chatId),
  );
  if (liveClosedChats.length !== closedChats.length) {
    setClosedChats(liveClosedChats);
  }

  // Backstop: if an optimistically-closed tab's removal delta never arrives, the
  // reconcile above can never drop it and the tab would stay hidden forever. The
  // desktop `closeTab` guard declines (without persisting or emitting a removal)
  // a streaming/queued/pending-plan chat; the close button is hidden for
  // streaming tabs, but a queued/pending-plan chat can still slip through. Bound
  // every optimistic entry so it is restored if no removal lands in time. A close
  // that DID persist evicts its summary first, dropping the entry via the
  // reconcile above and clearing this timer before it fires.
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

  // The tab list the bar and selection logic see: the projected summaries, minus
  // optimistically-closed tabs, plus the optimistic placeholder while pending.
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

  /**
   * Whether the in-panel chat tab strip renders at all.
   *
   * ON PHONE IT NEEDS MORE THAN ONE CHAT TO EARN ITS ROW. A tabbed interface
   * showing a single tab is chrome describing itself: at 412px it spends a full
   * row above a transcript that shows about six lines, truncates the one label
   * it has, and carries two controls that both sit under the 44px touch floor
   * (the `+` is roughly 33x29 and each close button roughly 20x20). No
   * competitor puts conversation switching in the transcript column on a phone.
   * The drawer still lists every chat, and new chat moves to the top bar, so
   * nothing becomes unreachable.
   *
   * ZERO IS NOT ONE, and both are hidden. An empty `tabSummaries` means "still
   * hydrating", not "nothing to show", and today that case renders a synthetic
   * `FallbackTab` reading "New chat" — a fake tab for a chat that does not
   * exist yet, which is exactly the self-describing chrome this removes.
   *
   * DRIVEN OFF THE RECONCILED LIST, deliberately. `tabSummaries` already folds
   * projected summaries together with the optimistic placeholder for a pending
   * new tab and with optimistically-closed tabs, so it can transiently read 2
   * and settle to 1 during a create or close round-trip. Reading the same list
   * the bar itself consumes is what keeps the strip from blinking in and out
   * mid-flight; a second count derived from `summaries` would not.
   *
   * Tablet and desktop keep the strip unconditionally: there is room for it
   * there and the behaviour is well understood.
   */
  const isPhoneLayout = useIsPhone();
  // Until the worktree's chats are read, an empty list is not a worktree
  // with no chats: the bar would only hold the fake "New chat" tab, so it
  // waits for the list. The panel strip above shows the wait.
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
      // CAN-1225: on a fresh mount (e.g. after reload) prefer the chat tab the
      // user last had open for this worktree, when it still exists. Falls back
      // to the desktop-active tab, then the first tab. This is intentionally
      // reload-scoped: this component is not re-keyed on `worktreeLocalId`, so
      // switching worktrees within a live session keeps a non-null
      // `selectedChatId` and takes the reset branch below rather than re-reading
      // the persisted tab — matching the ticket's page-reload restore scope.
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

  // CAN-1990: the sidebar chat search selects a chat at the SHELL level, so
  // this component must adopt that pick — otherwise the transcript (driven by
  // the shell derivation) and the tab-bar highlight (driven by the local
  // `selectedChatId`) would show two different chats. Selections this
  // component itself reports back round-trip to an equal value, so the
  // inequality guard makes those a no-op (and stops this from looping); a
  // fresh reload leaves `shellSelectedChat` unset, keeping the CAN-1225
  // persisted-tab restore above untouched. Render-phase (not an effect) so
  // the adoption applies before paint, matching the reconcile blocks above.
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

  // The portal shell supplies this derivation so its sibling activity rail
  // switches in the same render. Keep the local fallback for isolated embeds
  // and component tests that intentionally render RemoteControlChatView without the
  // shell.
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

  // Clamp to a chat the tab bar can actually show. `tabSummaries` hides
  // optimistically-closed chats immediately, but `shellEffectiveChatId` -- which
  // wins the chain above -- keeps resolving the closed chat until the desktop
  // delta lands. In that window the transcript rendered a chat with no tab to
  // highlight, which is the exact highlight/transcript mismatch this view is
  // meant to prevent (CAN-2446). Clamping the derivation (rather than just the
  // tab-bar prop) keeps every downstream consumer on the same chat.
  // An empty `tabSummaries` means "still hydrating", not "nothing visible", so
  // it is left alone.
  const effectiveChatId =
    // A bound panel pane supplies its own chat id and is the authority for it;
    // clamping would drop a just-created chat before its summary arrives.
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

  // Persist the user's chat-tab pick so reload restores it (CAN-1225). The tab
  // bar can also emit `null` (e.g. deselect); only a real id is worth storing.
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

  // CAN-1233: the `+` tab button. Mint a bare command id (a UUID satisfies the
  // desktop `validateId` `[a-z0-9-]` rule), but keep cloud optimistic state in
  // the same namespaced form its projection will emit.
  const [resumeRecoveryDraftChats, setResumeRecoveryDraftChats] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const resumeRecoveryDraftKey = (chatId: string): string =>
    JSON.stringify([
      'resume-recovery',
      sessionId,
      workspaceLocalId,
      worktreeLocalId,
      chatId,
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

  // Close a chat tab (the tab close button). Optimistically hide it, move the
  // selection to a neighbor if the closed tab was selected, and ask the desktop
  // to close it. The desktop honors its own streaming/queued/pending-plan guard.
  // The close button is hidden for streaming tabs (see ChatTabBar), so the common
  // declined-close cannot be triggered here; the bounded timeout above is the
  // backstop for any other decline (no removal delta) so a tab can never stay
  // hidden indefinitely.
  // The paired computer's schedules the closed chat runs, checked first, as
  // in the panel grid.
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
  // A close confirmed after the read picks its neighbor from the tabs and
  // selection as they are then, not as they were at the click.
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
    // Seen at once by a close confirmed in the same warning: it picks its
    // neighbor from the tabs left, and from the selection this one made.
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
      // The closed chat is gone, so its neighbor replaces it in the URL
      // rather than leaving a Back step to a chat that no longer opens.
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

  // Snapshot transcript for the active chat, mapped to the neutral wire shape
  // that seeds and extends the shared chat store as fuller history arrives.
  // Live deltas arrive via the store's own `chat.message` subscription.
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

  // The shared ChatPanel needs a stable id before the host resolves (or reuses)
  // the worktree's canonical empty tab. Keep the optimistic turn under this
  // local-only key, then atomically adopt it into the returned chat below.
  const provisionalChatId = provisionalWorktreeChatId(worktreeLocalId);
  const activeChatId = effectiveChatId ?? provisionalChatId;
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
      // A cloud chat reads its delegates' own chats over the web core
      // (CAN-6303); its field bodies stay unread here (no v2 content).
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

  // The active chat's composer settings from the shared store (the shared
  // ChatPanel's toggles write there, keyed by `activeChatId`). Carried inline
  // on each send so the desktop honors the browser composer's plan-mode /
  // thinking-level / proposal-mode. Primitive selectors — no shallow needed.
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

  // Lazy per-chat history fetch. Fires a `portal.state.request` with scope
  // `chat` whenever the user selects an unseen chat so the snapshot transcript
  // (which seeds the store) is fetched on demand instead of bundled eagerly.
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

  // Pull the active summary before resolving the selected model's explicit
  // harness below. Cloud summaries do not carry desktop's providerType.
  const activeSummary = useMemo(
    () => summaries.find((s) => s.chatId === effectiveChatId),
    [summaries, effectiveChatId],
  );
  // The chat this pane shows is not known until the worktree's chats are
  // read: the pane waits for them instead of offering a new chat, and a
  // send waits too, so it can't start a chat beside the ones on their way.
  const chatUnknown = activeSummary === undefined && chatListStatus !== 'ready';
  const retryChatList = useCallback((): void => {
    const request = { workspaceLocalId, worktreeLocalId };
    // A refused request never starts a read, so the list stays failed and
    // Try again stays on screen to press again.
    void onSendCommand({
      type: 'portal.state.request',
      target: request,
      payload: { scope: 'worktree', target: request },
    }).catch(() => undefined);
  }, [onSendCommand, workspaceLocalId, worktreeLocalId]);
  const isCloudChat = workspaceLocalId.startsWith(CLOUD_ID_PREFIX);
  const awaitingFirstCloudChat =
    isCloudChat &&
    activeSummary === undefined &&
    state.worktrees.some(
      (worktree) =>
        worktree.localId === worktreeLocalId &&
        worktree.setupPhase === 'git-pending',
    );
  // New Task's first message the server holds for this cloud worktree
  // (REG-3094): shown sent, under the setup status, until it is in the first
  // chat, with Stop taking it back. One taken back, or refused, stays on the server
  // with its text and shows here as the send-failure notice: Edit puts the
  // text in this composer, and Dismiss (or a send from here) lets it go.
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
    /** The reserved first chat's id, so the restore follows its adoption. */
    readonly chatId: string;
    readonly nonce: number;
    readonly text: string;
  } | null>(null);
  const firstMessageChatId =
    heldFirstMessage === undefined
      ? null
      : `${CLOUD_ID_PREFIX}${heldFirstMessage.chatId}`;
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
            // Shown as a sent prompt; only Stop applies: the server owns it.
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
  /**
   * Stop on the held message, or Dismiss on one not sent: the server takes
   * it back (Stop keeps its text for Edit; Dismiss lets the text go).
   */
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
  // Edit restores from the server's copy, into this composer, at the click:
  // keyed to the chat shown, so it is put back after the first chat is
  // adopted and the composer resets for it, and only ever into that chat.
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
  // Its composer keeps the draft but sends nothing until the message is in
  // (desktop queues follow-ups instead). Retry keeps the same held message.
  const firstMessageBlocksSend =
    (firstMessageWaiting || withdrawingFirstMessage !== null) &&
    showsFirstMessage;
  // The cloud catalog exists before the worktree's first chat does. Keep
  // using its owner-scoped projection while that chat is being provisioned.
  const availableModels =
    activeSummary?.availableModels ??
    (awaitingFirstCloudChat ? state.availableModels : undefined);
  const providerAvailability =
    activeSummary?.providerAvailability ??
    (awaitingFirstCloudChat ? state.providerAvailability : undefined);

  // Multi-repo directory-picker data. The workspace's child repos come from the
  // projected shell state; the picker only renders for multi-repo workspaces.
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
  // A cloud agent always starts at the worktree root (REG-3023), so a cloud
  // multi-repo chat has no directory to pick.
  const isMultiRepo =
    !isCloudChat &&
    activeWorkspace?.type === 'multi-repo' &&
    childRepos.length > 0;
  // The worktree chat tip (CAN-4904) names the project and the worktree as
  // the desktop does: its label, else its branch. A new worktree's projected
  // label is the generic "New worktree"; its branch is its own name.
  const activeWorktree = useMemo(
    () => state.worktrees.find((w) => w.localId === worktreeLocalId),
    [state.worktrees, worktreeLocalId],
  );
  // The first turn's setup status reads this worktree's Git setup phase,
  // clocked from its creation.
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

  // The provider session's cwd is fixed once the chat has started (its first
  // turn spawns the process), so the directory picker must lock after that —
  // mirroring desktop, which disables its picker once `hasStartedSession`.
  // A chat has started when the projected summary already has a turn group or
  // any transcript message is cached; a brand-new pending chat has neither.
  const hasStartedSession =
    (activeSummary?.chatTurnGroups?.length ?? 0) > 0 ||
    snapshotViewMessages.length > 0;

  // Optimistic send-time composer state with no projection yet (CAN-1217):
  //  - fast-mode has no projected value, so it starts off and is user-owned.
  //  - the directory picker seeds from the projected `selectedRepoId` until the
  //    user overrides it.
  // Each is a single most-recently-touched `{chatId, value}` slot guarded by
  // `chatId === activeChatId`: switching to a different chat deactivates the
  // override (the composer falls back to that chat's projection/default), and it
  // only reactivates if the user returns to the same chat before touching
  // another. Touching a control in a second chat overwrites the slot, so an
  // untouched-since prior chat is not remembered — acceptable because this is
  // provisional, non-persisted state pending the CAN-1217 projection.
  const [repoOverride, setRepoOverride] = useState<{
    chatId: string;
    repoId: string | undefined;
  } | null>(null);
  const repoOverrideActive = repoOverride?.chatId === activeChatId;
  // Display value for the picker chip: an explicit root override shows as
  // `undefined` ("Project root"); otherwise the projected repo id.
  const effectiveSelectedRepoId = repoOverrideActive
    ? repoOverride.repoId
    : activeSummary?.selectedRepoId;
  // Wire value: an explicit root override must carry the `__workspace_root__`
  // sentinel (not `undefined`) so the desktop overwrites a previously-selected
  // child repo instead of preserving it (`chat-service` treats a null
  // `selectedRepoId` as "no change"). See `resolveSendRepoId`.
  const wireSelectedRepoId = resolveSendRepoId({
    overrideActive: repoOverrideActive,
    overrideRepoId: repoOverride?.repoId,
    projectedRepoId: activeSummary?.selectedRepoId,
  });

  // Optimistic model selection (CAN-1218). Unlike fast-mode, the model IS
  // projected (`activeSummary.model`), so the override only bridges the brief
  // window between the click and the projection round-trip: it is cleared once
  // the projection catches up to the picked model (or the user switches chats),
  // so a later desktop-side model change is always reflected. A rejected
  // `portal.chat.set_model` never re-projects the model, so the override also
  // rolls back on the command's streamed failure (`failedCommandErrors`,
  // mirroring fast-mode) — otherwise the chip would stay stuck on a model the
  // desktop refused (e.g. a flag-gated id its registry does not have).
  // Render-phase reset (guarded so it can't loop), mirroring the directory
  // picker.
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
  // A provisional choice follows first-chat adoption, never an optimistic
  // sibling tab (which is not counted in the projected summaries yet).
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
  // Sign-in on add (REG-3030): a picker save or a Getting started row starts
  // sign-in for the MCP servers it attaches; the Activity rail lists the rest.
  const mcpSignInWorkspaceId =
    cloudCapabilityCatalogWorkspaceId(workspaceLocalId);
  const mcpSignIn = useMcpSignInOnAdd({
    enabled: isCloudChat && !sharedChat && !commandsDisabled,
    scope: sessionId,
    ...(mcpSignInWorkspaceId === undefined
      ? {}
      : { workspaceId: mcpSignInWorkspaceId }),
  });
  // Fast uses a separate chat-scoped setter; offer it once that chat exists.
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
  // Keystone tri-state (design §9 A2): absent → provider fallback; [] →
  // chip hidden; non-empty → the row's declared set, verbatim. Resolved
  // through the same shared helper (and the same captured-harness fallback)
  // the composer uses, so the transmitted level always equals the displayed
  // one — including on legacy hosts that project only `thinkingLevels`.
  const effectiveThinkingLevels = effectiveModelMetadata.thinkingLevels;
  // Pending cloud thinking settings, keyed by chat id — NOT a single
  // most-recently-touched slot like the overrides above. A pending setter must
  // survive the user visiting another chat and touching its thinking control;
  // only the entry for the chat whose command was handled may be written,
  // rolled back, or cleared.
  // Each entry clears render-phase once the projection confirms it (mirroring
  // the model override) so a later desktop-side change is always reflected;
  // until confirmation the map is bounded by chats with an unresolved setter
  // in this mounted view.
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
  // Use the same model-aware clamp as desktop and the shared effort controls;
  // a declared Low must survive even when Medium is also supported.
  const transmittedThinkingLevel =
    effectiveThinkingSetting === 'default' ||
    effectiveThinkingLevels.length === 0
      ? undefined
      : clampComposerThinkingLevel(
          effectiveThinkingSetting,
          effectiveThinkingLevels,
        );
  // Inheritance defers on the wire and displays the host's High default. The
  // store may still contain the concrete override being cleared.
  const displayedThinkingLevel = clampComposerThinkingLevel(
    effectiveThinkingSetting === 'default' ? 'high' : effectiveThinkingSetting,
    effectiveThinkingLevels,
  );

  // Optimistic plugin-selection override (CAN-1219), mirroring the model
  // override: hold the just-saved selection until the projected detail catches
  // up (compared by a stable fingerprint), then clear it render-phase so a later
  // desktop-side change is always reflected.
  const [pluginOverride, setPluginOverride] = useState<{
    chatId: string;
    selections: RemoteControlChatTabPluginSelections;
    fingerprint: string;
  } | null>(null);
  if (
    pluginOverride &&
    (pluginOverride.chatId !== activeChatId ||
      pluginSelectionsFingerprint(activeSummary?.pluginSelectionsDetail) ===
        pluginOverride.fingerprint)
  ) {
    setPluginOverride(null);
  }
  const effectivePluginSelections =
    pluginOverride?.chatId === activeChatId
      ? pluginOverride.selections
      : activeSummary?.pluginSelectionsDetail;

  // Selected capabilities the chat's bundle could not carry (REG-3042), as
  // the server recorded them. The picker renders them as rows with a status
  // and Remove; the producer's warnings are debug text and never shown.
  // Desktop projections never set `capabilityBundles`.
  const pluginSelectionsUnavailable =
    activeSummary?.capabilityBundles?.unavailable;

  const [fastModeOverride, setFastModeOverride] = useState<{
    chatId: string;
    value: boolean;
    commandId?: string;
  } | null>(null);
  if (
    fastModeOverride &&
    (fastModeOverride.chatId !== activeChatId ||
      projectionConfirmsFastMode(activeSummary, fastModeOverride.value) ||
      (fastModeOverride.commandId !== undefined &&
        state.failedCommandErrors[fastModeOverride.commandId] !== undefined))
  ) {
    setFastModeOverride(null);
  }
  const fastModeTouched = fastModeOverride?.chatId === activeChatId;
  // Seed the fast-mode chip from projected state. An untouched chip mirrors
  // the host, while a touched chip stays optimistic until projection catches up.
  const effectiveFastMode =
    fastModeSupported === false
      ? false
      : fastModeTouched
        ? fastModeOverride.value
        : (activeSummary?.fastMode ?? false);
  // The exact speed behind the chip. A touched chip is an explicit legacy Fast
  // or Regular command until the projection confirms it; otherwise the
  // projected speed wins, so a desktop Ultra fast choice is never shown as
  // Regular from its `false` boolean.
  const effectiveSpeed: CodexSpeed | undefined =
    fastModeSupported === false
      ? undefined
      : fastModeTouched
        ? fastModeOverride.value
          ? 'fast'
          : 'standard'
        : activeSummary?.speed;

  // Reconcile the shared store's plan/thinking composer settings from the
  // projected desktop state (CAN-1217, desktop → portal). `seedTabSettings`
  // applies WITHOUT re-persisting so it never echoes back to the desktop. Keyed
  // on the projected values only; the current store values ride refs so an
  // unrelated local change never re-triggers the reconcile AND a field the
  // desktop does not project is preserved (`seedTabSettings` writes all three
  // at once, so a missing projected field must fall back to the live value
  // rather than a hardcoded default that would clobber it).
  const seedTabSettings = useChatStore((s) => s.seedTabSettings);
  // Roll a pre-host optimistic send back on a `portal.chat.send` rejection
  // (CAN-1429). Selected by reference like the sibling store actions above —
  // zustand actions are closure-based (they capture `set`/`get`, never `this`),
  // so calling the detached reference is safe and the store makes stale or
  // authoritative-superseded rollbacks a no-op.
  const rollbackOptimisticSend = useChatStore((s) => s.rollbackOptimisticSend);
  // Pair each dispatched send's optimistic echo with its wire `userMessageId`
  // so the store reconciles the authoritative echo by identity even when the
  // host round trip outlives the text-skew window.
  const bindOptimisticSend = useChatStore((s) => s.bindOptimisticSend);
  const adoptThread = useChatStore((s) => s.adoptThread);
  const chatStoreApi = useChatStoreApi();
  const pendingFirstSendsRef = useRef(new Map<string, PendingFirstSend>());
  const failedCommandErrorsRef = useRef(state.failedCommandErrors);
  const failedCommandRefusalsRef = useRef(state.failedCommandRefusals);
  const [sendFailure, setSendFailure] = useState<SendFailure | null>(null);
  // Sends the desktop accepted but has not finished, keyed by command id. A
  // rejection can still stream in as a failed command after the waited
  // response returned.
  const acceptedSendsRef = useRef(
    new Map<string, { chatId: string; optimisticLocalId?: string }>(),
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
      setSendFailure({
        chatId: accepted.chatId,
        message,
        authored: failedCommandRefusalsRef.current?.[commandId] !== undefined,
      });
    },
    [rollbackOptimisticSend, setSendFailure],
  );
  const [localQueuedMessages, setLocalQueuedMessages] = useState<
    Array<{ chatId: string; message: RemoteControlQueuedMessage }>
  >([]);
  const [pendingAdoptionTargets, setPendingAdoptionTargets] = useState<
    Record<string, string>
  >({});
  // Keep each pending first send's latest visible selection without coupling
  // canonical thread adoption to that selection. A later command response may
  // still adopt/flush the pending turn, but only this mutable snapshot decides
  // whether it is also allowed to navigate the shell.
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
          );
        }
      }
      pendingFirstSends.clear();
    };
  }, []);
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
      for (const buffered of pending.buffered.splice(0)) {
        discardBufferedFirstSend(
          buffered,
          sourceChatId,
          'interrupted',
          webCoreRef.current,
        );
      }
      setLocalQueuedMessages((current) =>
        current.filter((entry) => !bufferedIds.has(entry.message.id)),
      );
      pendingFirstSendsRef.current.delete(sourceChatId);
      setPendingAdoptionTargets((current) => {
        if (current[sourceChatId] === undefined) return current;
        const next = { ...current };
        delete next[sourceChatId];
        return next;
      });
    },
    [rollbackOptimisticSend, setLocalQueuedMessages],
  );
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
      // Claim the handoff synchronously: the store adoption and selection
      // update below can trigger the projection effect before buffered commands
      // finish, and only one path may flush them.
      pending.adopting = true;
      setPendingAdoptionTargets((current) => ({
        ...current,
        [sourceChatId]: targetChatId,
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
            buffered.resolveDelivery?.();
          } catch (error) {
            buffered.rejectDelivery?.(error);
            // The command transport surfaces the queued-send failure.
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
        } catch {
          // Cancel is best-effort; the command transport surfaces failure.
        }
      }
      // A follow-up can be composed while the cancel round trip is pending.
      // Drain again before deleting the provisional record so it cannot be
      // stranded after the adoption claim.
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
      onSelectedChatIdChange,
      onSendCommand,
      sessionId,
      setLocalQueuedMessages,
      setPendingNewChats,
      setSelectedChatId,
    ],
  );

  // A waited command may be accepted without returning a chat id (for example,
  // while the desktop is reconnecting or when the HTTP wait expires). In that
  // case the authoritative chat-summary/message projection completes the same
  // pending-to-canonical handoff without dropping the optimistic in-flight UI.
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

  // An accepted command can also fail asynchronously. Roll back only once the
  // streamed command-failure projection names that command; a missing chat id
  // in the immediate accepted response is not itself a failure.
  useEffect(() => {
    failedCommandErrorsRef.current = state.failedCommandErrors;
    failedCommandRefusalsRef.current = state.failedCommandRefusals;
    for (const [sourceChatId, pending] of pendingFirstSendsRef.current) {
      const error =
        pending.commandId === undefined
          ? undefined
          : state.failedCommandErrors[pending.commandId];
      if (error !== undefined) {
        rollbackPendingFirstSend(sourceChatId, pending);
        if (!isCloudLocalId(pending.workspaceLocalId)) {
          showSendFailure({
            chatId: sourceChatId,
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

  // Fire a persistent composer setter (CAN-1217, portal → desktop). Resolved
  // command errors and transport rejections both invoke the rollback callback.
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
  /**
   * Publishes {@link handleCreateNewChat} to the host (the mobile top bar).
   *
   * Two indirections, both load-bearing. `handleCreateNewChat` is a plain
   * function rebuilt on every render, so registering it directly would re-run
   * the effect every render and hand the host a new identity each time; the
   * ref holds the latest closure while the registered wrapper stays stable, so
   * the host's button never re-renders for that reason and never calls a stale
   * closure either. Deregistering with `null` on unmount matters because the
   * top bar outlives this view: navigating from an active conversation to the
   * New Task surface unmounts the chat view, and a top bar still holding the
   * old handler would offer new chat on a surface that IS a new chat.
   */
  const createNewChatRef = useRef(handleCreateNewChat);
  // Refreshed in an effect, not during render: writing a ref while rendering is
  // a lint error here and a correctness hazard in general. The `useRef` seed
  // already holds the first render's closure, and effects run after every
  // render, so the ref is current well before any tap can reach it.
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
    // Capture the chat this command belongs to: the write below and the
    // rollback on failure must touch only ITS map entry, even if the user has
    // switched to another chat by the time the setter resolves.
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
    // Optimistic chip update, then the persistent `portal.chat.set_model`
    // setter. On success the desktop re-projects the authoritative model,
    // which clears the override above; on rejection (the desktop validates via
    // `resolveKnownModel`) the recorded commandId matches the streamed failure
    // and rolls the override back, and a transport rejection clears it
    // directly (mirroring `handleFastModeCommand`).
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
        // The cloud adapter resolves this provisional panel to the first chat
        // before issuing its PATCH; no provisional id reaches the server.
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
    // Optimistic chip/selector update, then the persistent
    // `portal.chat.set_plugin_selections` setter. The desktop normalizes and
    // re-projects the authoritative selections, which clears the override.
    setPluginOverride({
      chatId: activeChatId,
      selections: next,
      fingerprint: pluginSelectionsFingerprint(next),
    });
    if (!effectiveChatId) return Promise.resolve();
    const command = buildRemoteControlChatSetPluginSelectionsCommand({
      workspaceLocalId,
      worktreeLocalId,
      chatId: effectiveChatId,
      selections: next,
      // A cloud chat's save names the defaults the picker showed (CAN-9977).
      ...(isCloudLocalId(workspaceLocalId) &&
      base?.defaultsRevision !== undefined
        ? { basedOnDefaultsRevision: base.defaultsRevision }
        : {}),
    });
    // Preserve the desktop-connected portal's existing best-effort behavior.
    // Only cloud slash rows need to await the version-guarded hot swap before
    // their invocation text is inserted.
    if (!isCloudLocalId(workspaceLocalId)) {
      void fireComposerSetter(command);
      return Promise.resolve();
    }
    const clearMatchingOverride = (): void => {
      setPluginOverride((current) =>
        current?.chatId === activeChatId &&
        current.fingerprint === pluginSelectionsFingerprint(next)
          ? null
          : current,
      );
    };
    return onSendCommand(command)
      .then((response) => {
        if (response.error !== undefined) {
          clearMatchingOverride();
          // The picker keeps the person's edits for the chat it shows next.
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
    // Cloud chats report send failures through the cloud send banner.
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
      // Preserve the host's empty-tab reuse contract on the first send. The
      // canonical id is returned by the command and adopted below.
      selectedChatId: effectiveChatId ?? null,
      text: trimmed,
      userMessageId,
      // Serialized `@`-mention pills minted by the shared panel's composer
      // (CAN-742 follow-up); the desktop persists them with the user message.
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
      // Only carry fast-mode once the user has actually toggled it, so an
      // untouched composer never overrides the desktop chat's default.
      fastMode: !sharedChat && fastModeTouched ? effectiveFastMode : undefined,
      selectedRepoId: sharedChat ? undefined : wireSelectedRepoId,
    });
    if (cloudTurnTiming !== undefined)
      bindCloudSubmissionTiming(payload, cloudTurnTiming);
    const pendingFirstSend =
      pendingFirstSendsRef.current.get(provisionalChatId);
    if (pendingFirstSend) {
      const id =
        cloudTurnTiming === undefined
          ? `local-queue-${worktreeLocalId}-${Date.now()}-${pendingFirstSend.buffered.length}`
          : conversationV2RequestEntryId(cloudTurnTiming.requestId);
      const buffered: BufferedFirstChatSend = {
        id,
        payload,
        attachments: context.cloudAttachments,
        attachmentAttempt: attachmentAttempt
          ? { key: attachmentAttempt.key, signature }
          : undefined,
      };
      const delivery = attachmentAttempt
        ? new Promise<void>((resolveDelivery, rejectDelivery) => {
            buffered.resolveDelivery = resolveDelivery;
            buffered.rejectDelivery = rejectDelivery;
          })
        : undefined;
      pendingFirstSend.buffered.push(buffered);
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
      const pending: PendingFirstSend = {
        workspaceLocalId,
        worktreeLocalId,
        userMessageId,
        selectedChatId: sendChatId,
        buffered: [],
        stopRequested: false,
        optimisticLocalId,
        adopting: false,
      };
      pending.deadlineTimer = setTimeout(() => {
        rollbackPendingFirstSend(sendChatId, pending);
      }, REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS);
      pendingFirstSendsRef.current.set(sendChatId, pending);
    }
    // Bind the panel-minted optimistic echo to the `userMessageId` this send
    // carries on the wire: the desktop's authoritative echo returns under that
    // id with a dispatch-time `createdAtMs`, which a slow round trip pushes
    // past the store's text-skew reconcile window. The identity binding
    // removes the optimistic bubble regardless; rollback below clears it.
    if (optimisticLocalId !== undefined) {
      bindOptimisticSend(sendChatId, { optimisticLocalId, userMessageId });
    }
    // Capture the chat id and optimistic id AT SEND TIME. A rejection that
    // resolves after the user has switched tabs must roll back the thread where
    // the optimistic bubble was created — `activeChatId` here — not whatever
    // thread is selected when the rejection lands (CAN-1429). `optimisticLocalId`
    // is present only for an idle-path send; a queued follow-up leaves it
    // undefined so its rejection can never lower the active host turn.
    return (async (): Promise<void> => {
      try {
        // A replacement must retire the server's copy under the same rollback handling.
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
        // A retry after a lost response (same `userMessageId`) starts no turn
        // and emits no new echo, so nothing else would reconcile its
        // optimistic row; the committed message stands. The desktop answers
        // `already_applied`, or the server replays the lost attempt's own
        // receipt after its echo already reached this thread.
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
        } else if (reportsSendFailure) {
          acceptedSendsRef.current.set(result.commandId, {
            chatId: sendChatId,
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
        // Pre-host rejection: return the composer to idle by rolling this exact
        // optimistic send back. The store no-ops the call when the raise was
        // already superseded (an authoritative frame won the race, or a newer
        // send owns it) or when there was no optimistic row (a queued send), so
        // this never lowers an authoritative or newer turn.
        const pending = pendingFirstSendsRef.current.get(sendChatId);
        if (pending) {
          rollbackPendingFirstSend(sendChatId, pending);
        } else if (optimisticLocalId !== undefined) {
          rollbackOptimisticSend(sendChatId, { localId: optimisticLocalId });
        }
        if (reportsSendFailure) {
          setSendFailure({
            chatId: sendChatId,
            message: sendFailureMessage(error),
            authored: isAuthoredSendFailure(error),
          });
        }
        // The command transport surfaces its own delivery/error UI. Propagate
        // failure to the composer as the delivery acknowledgement so ready
        // attachment refs remain available for retry.
        throw error;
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
    // The held first message has no turn to cancel: Stop takes it back.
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
      } catch {
        // Cancel is best-effort; ignore rejection to avoid an unhandled reject.
      }
    })();
  };

  // A cloud chat's agent asks in the composer, as on desktop (CAN-5652).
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
  // A paired desktop's question is asked in the composer too.
  const remoteControlQuestion = useRemoteControlComposerQuestion(
    isCloudChat ? null : askUserInteraction,
    isCloudChat
      ? undefined
      : {
          workspaceLocalId,
          chatId: effectiveChatId,
          // A missing row means the computer's rows are withheld: treat the
          // request as unreachable, never as settled.
          offline: commandsDisabled || activeSummary === undefined,
        },
  );
  // CAN-4716: "Use <model>" on a Codex account model notice switches this
  // paired chat's model, then resends the prior user message. Cloud chats and
  // view-only shares render the notice read-only.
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
    const pendingTargetChatId = pendingAdoptionTargets[provisionalChatId];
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
    visibleHostEntryIds,
  ]);
  const pendingQueuedMessageIds = useMemo(() => {
    const pendingTargetChatId = pendingAdoptionTargets[provisionalChatId];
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
    visibleHostEntryIds,
  ]);

  /**
   * A chat whose FIRST send is still in flight: queued work exists, and the
   * transcript has not produced anything yet.
   *
   * This is the last leg of the guest handoff, and nothing else covered it.
   * `transcriptPending` is false because stage two settled; `historyLoading` is
   * false because it clears when the history request DISPATCHES rather than
   * when data lands; and the `messageCount > 0` clause that covers that same
   * post-dispatch window for an existing chat cannot fire on a chat that has no
   * messages yet. What rendered instead was the generic "send a message" empty
   * state — an idle instruction, on a chat whose send was already in flight,
   * which is why the surface read as finished and static until the first turn
   * event arrived.
   *
   * Deliberately keyed on the QUEUE rather than on message counts: a chat the
   * user opened and has not sent on is genuinely empty and must be allowed to
   * reach its resting state, so a signal that can never clear (an empty
   * transcript) would spin forever.
   *
   * It drives the "starting your chat" row under the queued bubble inside the
   * transcript column, not the full-area empty-state placeholder.
   */
  const firstSendInFlight =
    queuedMessages.length > 0 && snapshotViewMessages.length === 0;

  // Voice mode's view covers this panel, never the sidebar (CAN-8468).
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
                // Highlight what is actually RENDERED, not the local pick. The
                // transcript below is driven by `effectiveChatId`, which prefers the
                // shell's derivation; highlighting `selectedChatId` let the two
                // diverge whenever the shell resolved a chat the local state had not
                // adopted — e.g. opening a worktree whose live chat was started by a
                // hook, which rendered the hook chat while the tab bar highlighted
                // the restored first tab (CAN-2446). The standalone tab bar below
                // already highlights the id it renders.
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
          {/* Without the tab bar (a bound panel), the cloud chat's Secrets
          control floats at the panel's top edge; it renders nothing while
          the chat holds no secret. */}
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
          {/* Height-constrained slot for the shared ChatPanel: the panel renders
          `h-full`, so it must sit in a `min-h-0 flex-1` flex child rather than
          competing with the tab bar's height inside the section's flex column.
          Without this the panel's `h-full` resolves to the full section height,
          the tab-bar height overflows the section, and (with a long transcript)
          the composer's toolbar row is pushed below the viewport fold instead
          of the transcript scrolling internally (CAN-1221). */}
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
                      // Worktree chats only; Cowork retry stays a recorded
                      // divergence (CAN-7435).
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
                      // Each member takes its rank in the composer's one-notice
                      // slot here: the fragment is opaque to the panel.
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
                            // This view renders no No billing source notice;
                            // the paired desktop's composer owns it.
                            noBillingSource: false,
                            aiCreditsBannerVisible: false,
                          }).queuedCreditNoticeVisible && (
                            // Provider choice lives on the paired desktop's
                            // composer notice (CAN-6860), so this one only says
                            // the message is saved and offers no purchase.
                            <ComposerNoticeRank kind="credits-held">
                              <CreditsNotice
                                condition="queued_held"
                                owner={REMOTE_CONTROL_QUEUED_CREDITS_OWNER}
                                placement="composer"
                                purchase={
                                  REMOTE_CONTROL_QUEUED_CREDITS_PURCHASE
                                }
                              />
                            </ComposerNoticeRank>
                          )}
                        {sendFailure?.chatId === activeChatId ? (
                          // A later send's failure: news only, dropped when
                          // outranked.
                          <ComposerNoticeRank kind="send-refused">
                            <SendFailureNotice
                              message={sendFailure.message}
                              authored={sendFailure.authored === true}
                              onDismiss={(): void => setSendFailure(null)}
                            />
                          </ComposerNoticeRank>
                        ) : null}
                        {notSentFirstMessage !== null ? (
                          // Not a plain clear: dismissing withdraws the
                          // message, so it waits as a blocker, never drops.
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
                      // Creating a bound panel mounts another view instance; its
                      // local recovery set is empty, but the staged draft survives.
                      resumeRecoveryDraftChats.has(activeChatId) ||
                      carriedComposerDrafts.has(
                        resumeRecoveryDraftKey(activeChatId),
                      )
                        ? resumeRecoveryDraftKey(activeChatId)
                        : heldFirstMessage !== undefined && showsFirstMessage
                          ? provisionalChatId
                          : undefined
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
                            save: (selections, allowed): Promise<void> =>
                              saveRemoteControlDeferredPluginPolicy(
                                onSendCommand,
                                {
                                  kind: 'worktree',
                                  workspaceLocalId,
                                  worktreeLocalId,
                                  chatId: effectiveChatId,
                                  selections,
                                  deferredToolsAllowed: allowed,
                                },
                              ),
                          }
                        : undefined
                    }
                    {...(isCloudChat && !sharedChat ? { mcpSignIn } : {})}
                    {...(pluginSelectionsUnavailable === undefined
                      ? {}
                      : { pluginSelectionsUnavailable })}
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
  pendingSend?: { chatId: string; commandId: string };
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
  // TODO(CAN-932): standalone/cowork chat still owns the legacy transcript,
  // optimistic merge, and composer adapter. Its shared ChatPanel adoption and
  // the deletion of those remaining portal-chat helpers are intentionally
  // deferred from the CAN-742 worktree-chat corrective scope.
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
  // Sends the desktop accepted but has not finished. A rejection can still
  // stream in as a failed command; it ends the optimistic turn like an
  // immediate rejection does.
  const [acceptedSends, setAcceptedSends] = useState<
    Array<{
      commandId: string;
      chatId: string;
      text: string;
      optimisticIds: ReadonlySet<string>;
    }>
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
  // A typed send while the turn runs may steer it (CAN-10289). Sends decide
  // from the chat they go to, as the latest shell state has it.
  const coworkSteer = useCoworkRunningTurnSend(
    state.standaloneChats.find((c) => c.localId === resolvedChatId),
  );
  // The first send that steers wears the first-steer note (CAN-10306).
  const noteSteeredSend = useFirstSteerNoteArming();
  const standaloneChatsRef = useRef(state.standaloneChats);
  useLayoutEffect(() => {
    standaloneChatsRef.current = state.standaloneChats;
  }, [state.standaloneChats]);
  // This view's sends still waiting for their receipt: another send meanwhile
  // queues behind them rather than asking to steer.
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
  // A live Cowork chat's visuals, read from the paired computer on the pair
  // its history uses (CAN-7432). An archived standalone chat and a cloud
  // chat have none.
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
  // Skipped-Mod notices resolve this chat's folder on the desktop the way
  // its launches do: the cowork project and its work entry (or home).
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
  // The desktop answers a Cowork chat's questions through its work entry.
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
  // The standalone chat's composer asks its questions (CAN-5652).
  const standaloneQuestion = useRemoteControlComposerQuestion(
    askUserInteraction,
    {
      workspaceLocalId: questionChat?.projectLocalId,
      chatId: resolvedChatId,
      offline: commandsDisabled || questionChat === undefined,
    },
  );

  // Lazy per-chat history fetch for standalone chats. Mirrors the worktree
  // branch above so re-selecting a standalone chat already in the cache is
  // instant — the dedupe Set inside the hook also short-circuits the
  // re-fire when `useRemoteControlStateRequest`'s `standalone_chat` scope has
  // already pulled the transcript for that chat once this session.
  const { loading: chatHistoryLoading } = useChatHistory({
    sessionId,
    chatId: resolvedChatId ?? null,
    scope: 'standalone',
    projectLocalId: standaloneChat?.projectLocalId,
    hasCachedMessages: visibleMessages.length > 0,
    commandsDisabled,
    send: onSendCommand,
  });

  // Synthesize a single-tab summary so the standalone chat reuses the same
  // ChatTabBar component as worktree chats. Forward the chat's `providerType`
  // so the tab leading icon dispatches to the Claude/Codex logo the same way
  // worktree-scoped tabs do.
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

  // Optimistic model override (CAN-1219), mirroring the worktree model chip:
  // hold the just-selected model until the projected standalone summary catches
  // up, then clear it render-phase so a later desktop-side change is reflected.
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

  const [composerText, setComposerText] = useState('');
  const failSend = (
    failure: SendFailure,
    optimisticIds: ReadonlySet<string>,
    text: string,
    restoreText = true,
  ): void => {
    setOptimisticMessages((current) =>
      current.filter((message) => !optimisticIds.has(message.localMessageId)),
    );
    setSendFailure(failure);
    if (restoreText && text && failure.chatId === targetChatId) {
      setComposerText((current) => (current === '' ? text : current));
    }
  };
  // Settle accepted sends against the streamed command outcome, render-phase
  // (the state-adjusting pattern the model override above uses).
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
          send.text,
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
  // Cowork/standalone chats have no projected composer state, so the
  // thinking/fast chips are controlled locally here (CAN-1217). They carry onto
  // the `portal.standalone_chat.send` payload's additive `thinkingLevel` /
  // `modelConfig.fastMode` fields.
  const [standaloneThinking, setStandaloneThinking] =
    useState<ThinkingLevel>('off');
  const [standaloneFast, setStandaloneFast] = useState(false);
  // Track whether the user actually cycled each chip. Standalone chats have no
  // projected value to seed from, so an UNTOUCHED chip must omit its field on
  // send — otherwise every send would persist `thinkingLevel: 'off'` onto the
  // desktop tab and silently clobber a level the user set on desktop.
  const [standaloneThinkingTouched, setStandaloneThinkingTouched] =
    useState(false);
  const [standaloneFastTouched, setStandaloneFastTouched] = useState(false);
  // Clear the draft when the user switches to a different standalone chat so
  // composer text never leaks across chats. Keyed on `targetChatId` (the
  // sidebar selection), not `resolvedChatId`, so the canonical-id override that
  // lands mid-send does not wipe the in-flight draft. Derived-state-from-
  // previous-render pattern (no effect → no setState-in-effect).
  const [draftChatId, setDraftChatId] = useState(targetChatId);
  if (targetChatId !== draftChatId) {
    setDraftChatId(targetChatId);
    setComposerText('');
    // Reset the locally-controlled thinking/fast chips too, so switching to a
    // different standalone chat never carries the prior chat's composer
    // settings into that chat's first send.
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
  // The editor focuses itself once when it opens, unless the user started
  // typing elsewhere (the composer) while the lock was pending.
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
        // A refusal for a chat the user has left explains nothing here.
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
  /** Saves `text` to the queued entry, or with no text cancels the edit. */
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

  // A row can leave the queue while its editor is open (another client
  // cancelled it). Release the edit so other rows stay editable, and keep any
  // changed text visible so the user can copy it.
  const standaloneQueuedMessages = standaloneChat?.queuedMessages;
  const visibleStandaloneQueued = (standaloneQueuedMessages ?? []).filter(
    (queuedMessage) => queueEdit?.id !== queuedMessage.id,
  );
  const visibleStandaloneQueuedIds = visibleStandaloneQueued.map(
    (queuedMessage) => queuedMessage.id,
  );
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
  // The entry being edited takes the composer's place (CAN-3607).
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
        // Only carry a chip the user actually touched, so an untouched composer
        // preserves the desktop chat's own default instead of overwriting it.
        ...(standaloneThinkingTouched
          ? { thinkingLevel: standaloneThinking }
          : {}),
        // Fast mode is a Codex-only capability; only carry it for Codex chats.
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
    const optimisticTurn = turnInFlight
      ? []
      : createOptimisticRemoteControlTurn({
          scope: 'standalone',
          localChatId: sendChatId,
          workspaceLocalId: standaloneChat?.projectLocalId,
          text,
        });
    const optimisticIds: ReadonlySet<string> = new Set(
      optimisticTurn.map((message) => message.localMessageId),
    );
    if (optimisticTurn.length > 0)
      setOptimisticMessages((current) => [
        ...pruneOptimisticChatMessages(current, messages),
        ...optimisticTurn,
      ]);
    setSendFailure(null);
    setComposerText('');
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
        text,
        !input?.cloudAttachments?.length,
      );
      throw error;
    } finally {
      sendsInFlightRef.current -= 1;
    }
    if (attachmentAttempt)
      completeAttachmentSendIdentity(attachmentAttempt.key);
    // An accepted Cowork turn counts toward the GitHub star prompt, as on
    // desktop (CAN-5604).
    void gitHubStarPromptStore?.getState().noteTurnSent();
    const commandId = result.commandId;
    setAcceptedSends((current) => [
      ...current,
      { commandId, chatId: sendChatId, text, optimisticIds },
    ]);
    const next = result.chatId;
    if (next && next !== resolvedChatId) {
      setOverrideChat({ baseChatId: targetChatId, chatId: next });
    }
  };

  const handleStop = async (): Promise<void> => {
    if (!resolvedChatId) return;
    const request = buildStandaloneChatCancelRequest(state, resolvedChatId);
    if (!request) return;
    await onSendCommand(request);
  };

  // Voice mode's view covers this panel, never the sidebar (CAN-8468).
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
        {/* A Cowork chat's attachments and file links had only the Portal
          session's reads, so neither is offered here (CAN-5986). */}
        <ChatMessageAttachmentInteractionProvider value={null}>
          <TranscriptFileLinkInteractionProvider value={null}>
            <Surface
              ref={setVoiceModeHost}
              as="section"
              variant="workspace-panel"
              className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
              data-testid="remote-control-panel-standalone-chat"
              // Chat keeps plain line breaks (see canopy-tokens-core.css).
              data-chat-window
            >
              <VoiceModeViewHost
                element={voiceModeHost}
                title={chatTitle}
                computerName={voiceModeComputerName ?? null}
                renderProductMark={renderVoiceModeProductMark}
              >
                {/*
        Hidden on phone, for the same reason the worktree strip is (D10) and
        with even less to lose: this bar is ALWAYS exactly one read-only tab
        with a dead `+` and no close button, so at phone width it is a full row
        above the transcript describing a tabbed interface that has no second
        tab to switch to. There is no action to relocate — `onCreateNew` is
        already a no-op here — so it simply goes. Tablet and desktop keep it.
      */}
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
                        // No No billing source notice renders here (see above).
                        noBillingSource: false,
                        aiCreditsBannerVisible: false,
                      }).queuedCreditNoticeVisible && (
                        <CreditsNotice
                          condition="queued_held"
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
                        // Into the live editor, which this view's ChatInput takes
                        // for this chat (insertChatId): the held text reaches an
                        // editor only while it is empty. The edit stays until the
                        // composer took it, and a cleared edit sends nothing
                        // (CAN-6801).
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
                    {/* The entry being edited steps out of the queue: its editor
                         takes the composer's place (CAN-3607). */}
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
                {/* The surface's own composer gutter. `ChatInput` no longer carries a
          horizontal inset of its own, so the 16px that used to come from the
          control is stated here instead; `shrink-0` moves with it, because this
          wrapper is now the flex item the flex-1 transcript would otherwise
          squeeze. */}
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
                      question={standaloneQuestion}
                      // A Cowork chat's attachments went through the Portal
                      // session, retired with Portal (CAN-5986): none here.
                      cloudAttachmentChatId={resolvedChatId}
                      insertChatId={resolvedChatId}
                      // Voice mode talks in the chat once the computer has it:
                      // the same project, Work Entry and chat desktop uses.
                      voiceModeChatId={
                        standaloneChat ? resolvedChatId : undefined
                      }
                      composerText={composerText}
                      setComposerText={setComposerText}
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
                      // The computer resolves a Cowork chat's `/` inventory only
                      // once it has a Work Entry; until then the menu lists the
                      // computer's discovery rows (CAN-7217). The computer reads
                      // the tab by the chat's canonical id, as the queue does.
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
                      // Standalone/cowork model picker (CAN-1219): mirrors desktop cowork's
                      // persistent picker. The catalog + availability come projected on the
                      // standalone summary; selecting fires `portal.standalone_chat.set_model`.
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
                          ? (selections): Promise<void> =>
                              saveRemoteControlStandalonePluginSelections(
                                onSendCommand,
                                {
                                  projectLocalId: standaloneChat.projectLocalId,
                                  chatId: resolvedChatId,
                                  selections,
                                },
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
                              save: (selections, allowed): Promise<void> =>
                                saveRemoteControlDeferredPluginPolicy(
                                  onSendCommand,
                                  {
                                    kind: 'standalone',
                                    projectLocalId: standaloneProjectLocalId,
                                    chatId: resolvedChatId,
                                    selections,
                                    deferredToolsAllowed: allowed,
                                  },
                                ),
                            }
                          : undefined
                      }
                      onSelectModel={handleSelectModel}
                      // Cowork/standalone chats have no plan mode on desktop (the composer
                      // disables it for cowork targets and sends dispatch with
                      // `planMode: false`), so hide the chip here for parity. Thinking-level
                      // and fast-mode are controlled here and carried on the
                      // `portal.standalone_chat.send` payload's additive `thinkingLevel` /
                      // `modelConfig.fastMode` fields (CAN-1217).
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
  messages: RemoteControlChatMessageView[];
  hydrating: boolean;
  turnInFlight: boolean;
  /**
   * Lazy-load plan: true while the active chat's transcript is being
   * fetched on demand. Renders a skeleton/spinner placeholder so the user
   * sees feedback during the round-trip; an empty-state hint replaces it
   * once the response arrives.
   */
  chatHistoryLoading?: boolean;
  /** Delegations whose internal request is queued for this parent chat. */
  waitingDelegationIds?: readonly string[];
  /**
   * Identity of the chat being rendered.
   *
   * The transcript instance is REUSED across chat switches (the render site
   * passes no `key`), so without this the scroll pin and the DOM `scrollTop`
   * both survive into the next conversation: opening a chat from the drawer
   * after scrolling up in the previous one lands at an arbitrary offset with
   * the return control already showing. Supplying the id lets the pin re-arm
   * on the switch, which is what makes a freshly opened chat show its latest
   * turn.
   */
  chatId?: string | null;
  /** Interactive AskUserQuestion state for this chat's question cards. */
  interaction?: AskUserQuestionInteraction | null;
}

/**
 * Internal renderer for the message list. Exported so unit tests can pin
 * the lazy-load skeleton path without standing up the full
 * {@link RemoteControlChatView} + hook scaffolding.
 */
/**
 * Wake timers whose stamp this transcript hides. It lists every timer as its
 * own stamp and draws no wake rows, so a wake's turn whose last run is a
 * later one (a continuation, a Resume) shows only that run's stamp. The
 * wake's timer stays in the messages: it marks where the wake's turn starts,
 * which turn grouping and run-card placement read.
 */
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

/**
 * Where a wake's shown stamp renders: after the last reply of its turn. The
 * display order puts a wake's own timer first, since it opens the turn, so
 * its stamp and the cards on it would otherwise sit above the output they
 * close. Maps a reply's id to the wake timer rendered after it.
 */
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

export function ChatTranscript({
  messages,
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
  const showStarting = useMemo(() => {
    return (
      turnInFlight &&
      neutralMessages.filter((message) => message.role === 'user').length ===
        1 &&
      !neutralMessages.some(
        (message) =>
          message.status === 'failed' ||
          message.status === 'cancelled' ||
          (message.role === 'assistant' &&
            (message.text.trim().length > 0 ||
              message.parts?.some((part) =>
                isStartingTurnOutput(part.kind, part.data),
              ))) ||
          message.parts?.some(
            (part) =>
              part.kind === 'turn_timer' &&
              typeof part.data === 'object' &&
              part.data !== null &&
              'completedAt' in part.data &&
              typeof part.data.completedAt === 'number',
          ),
      )
    );
  }, [neutralMessages, turnInFlight]);
  const renderedMessages = useMemo(
    () =>
      messages.filter((message, index) => {
        const isEmptyAssistantTurnPlaceholder =
          message.role === 'assistant' &&
          (message.status === 'pending' || message.status === 'streaming') &&
          !message.content &&
          (!Array.isArray(message.parts) || message.parts.length === 0);
        const neutral = neutralMessages[index];
        const isStartingTimer =
          showStarting &&
          neutral.text.trim().length === 0 &&
          (neutral.parts?.length ?? 0) > 0 &&
          neutral.parts?.every((part) => part.kind === 'turn_timer') === true;
        return !isEmptyAssistantTurnPlaceholder && !isStartingTimer;
      }),
    [messages, neutralMessages, showStarting],
  );

  const outputlessResumes = useMemo(
    () => outputlessProjectedAutoResumes(neutralMessages, turnInFlight),
    [neutralMessages, turnInFlight],
  );
  // One conversion and one turn grouping, read by the run-card slots and the
  // wake stamps this transcript hides.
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
    const neutral = neutralRendered;
    const byId = new Map(
      neutral.map((message) => [message.messageId, message]),
    );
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
        const message = byId.get(id);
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
    // Each run renders once across the chat (CAN-4690). The Portal has no
    // live section, so a run stays in its home turn while it runs.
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
  }, [neutralRendered, renderedTurns]);
  // The rows this list draws now, in draw order, for agent-sent runs
  // (`agentSentRuns`): a user message is its message, and anything else
  // that draws is `null`. A turn's artifact and file slot draws only from
  // assistant parts, so a slot over user messages alone is skipped.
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
        {hiddenWakeStamps.has(message.localMessageId) ? null : (
          <ChatMessageRenderer
            message={message}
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

  /**
   * Whether the transcript is currently PINNED to its tail.
   *
   * The effect below used to assign `scrollTop = scrollHeight` on every delta
   * unconditionally. On a desktop viewport that is invisible, because the tail
   * is usually already on screen. On a phone showing roughly six lines it makes
   * the transcript unreadable during a turn: scrolling up to re-read anything
   * is undone by the very next token, and there was no affordance to get back
   * down either. The guard is width-independent on purpose — the behaviour was
   * wrong at every width, the phone is just where it became impossible to
   * ignore — so it lands for desktop too.
   *
   * State, not a ref, because the scroll-to-bottom control has to render off
   * it. It starts pinned: a freshly opened chat should show its latest turn.
   */
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  /**
   * How far from the tail still counts as "at the bottom", in CSS pixels.
   *
   * Generous rather than exact. Sub-pixel layout, a fractional device pixel
   * ratio, and a streaming row that grows between the scroll event and the
   * measurement all put `scrollTop` a few pixels short of the true maximum, and
   * a tight threshold would silently unpin a user who never scrolled at all.
   */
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
    // Set directly rather than waiting for the scroll event: the control has to
    // disappear on the tap that was aimed at it, and a programmatic assignment
    // does not always fire a scroll event in every engine.
    setPinnedToBottom(true);
  }, []);

  /**
   * The tail user message, or `null` when the reader has not sent anything.
   *
   * Used to detect a SEND. Sending is an explicit request to be at the tail —
   * nobody types a message hoping to watch it appear off-screen — so it re-arms
   * the pin even when the reader had scrolled up to re-read something. Derived
   * from the transcript rather than plumbed down from the composer so it holds
   * for every path that can append a user message (composer, retry, a queued
   * message flushing) instead of only the one wired up today.
   */
  const lastUserMessageId = ((): string | null => {
    for (let index = renderedMessages.length - 1; index >= 0; index -= 1) {
      const message = renderedMessages[index];
      if (message?.role === 'user') {
        return message.localMessageId;
      }
    }
    return null;
  })();

  // RE-ARM THE PIN, during render rather than from an effect.
  //
  // Two events mean "the reader wants to be at the tail again", and neither was
  // handled before:
  //
  // - A SEND. Nobody types a message hoping to watch it appear off-screen. If
  //   the reader had scrolled up to re-read something, their own message and the
  //   streaming reply would land behind the 44px return pill.
  // - A CHAT SWITCH. This component is reused across chats (the render site
  //   passes no `key`), so a stale `false` pin and a stale `scrollTop` would
  //   both survive into the next conversation and open it at an arbitrary
  //   offset.
  //
  // This is React's documented "adjusting state when a prop changes" pattern —
  // comparing against previous state during render and calling the setter
  // immediately, so React re-renders before committing rather than painting a
  // wrong frame and cascading. An effect would be the wrong tool twice over: it
  // would paint the wrong frame first, and `react-hooks/set-state-in-effect`
  // (correctly) rejects it.
  const [armedChatId, setArmedChatId] = useState(chatId);
  const [armedUserMessageId, setArmedUserMessageId] =
    useState(lastUserMessageId);
  if (armedChatId !== chatId) {
    setArmedChatId(chatId);
    // Adopt the new chat's tail message as already-seen, so switching INTO a
    // chat that happens to end in a user message does not immediately read as
    // a fresh send on the next comparison.
    setArmedUserMessageId(lastUserMessageId);
    setPinnedToBottom(true);
  } else if (armedUserMessageId !== lastUserMessageId) {
    setArmedUserMessageId(lastUserMessageId);
    // `null -> firstId` on a brand-new transcript is not a send, and it is
    // already pinned; re-arming there would be a redundant jump.
    if (lastUserMessageId !== null) {
      setPinnedToBottom(true);
    }
  }

  // `useLayoutEffect`, not `useEffect`, and that is load-bearing rather than
  // cargo-culted: a passive effect runs AFTER paint, so on a chat switch the
  // browser would show the new transcript at the previous chat's `scrollTop`
  // for one frame before this corrected it — precisely the artifact the
  // chat-switch re-arm exists to remove. The render-phase re-arm above only
  // removes the wrong frame for the return pill; this removes it for the
  // scroll position itself. The write is a single `scrollTop` assignment
  // against a ref, so the cost of running it before paint is negligible.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    // THE WHOLE POINT: only follow the tail for a reader who is already there.
    if (!pinnedToBottom) return;
    node.scrollTop = node.scrollHeight;
    // `pinnedToBottom` is deliberately NOT a dependency, and that omission is
    // what keeps the guard honest: scrolling manually back down to within the
    // threshold flips the flag but changes none of these deps, so it does NOT
    // re-run and jump the reader to a tail that has moved on. `chatId` and
    // `lastUserMessageId` ARE deps, because the two re-arms above set the flag
    // during render — by the time this commits, `pinnedToBottom` is already
    // `true` and the dep change is what lets the jump actually happen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderedMessages.length, turnInFlight, chatId, lastUserMessageId]);

  /**
   * A new turn arriving while the reader is scrolled up is exactly when the
   * control has to be there, so it is offered whenever there is transcript to
   * return to and the reader has left the tail.
   */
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
            {/* Fallback working indicator for the send→timer-frame gap; once
                a live streaming timer row is in the transcript tail it owns
                the spinner (CAN-2342). */}
            {showStarting ? (
              <TurnWorkHeader starting dataTestId="turn-starting-status" />
            ) : turnInFlight && !hasLiveStreamingTimer(renderedMessages) ? (
              <TurnTimer isStreaming />
            ) : null}
          </Stack>
        )}
      </div>
      {/*
        The way back down, and the other half of the conditional auto-scroll
        above: taking the hijack away without offering a return would trade one
        stuck state for another.

        A sibling of the scroll container rather than a child of it, so it stays
        put instead of riding the content it is offering to scroll. The shared
        Button provides the opaque surface and coarse-pointer hit area.
      */}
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
        {transcript}
      </InterruptedCreditRefusalsProvider>
    </StreamingTranscript>
  );
}
