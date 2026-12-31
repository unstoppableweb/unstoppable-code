import { beginQueuedHookEdit } from '../queued-hook-edits';
import { holdChatSend } from '../chat-sends-in-flight';
import { createChatCommandEnvelope } from '../revisioned-commands';
import {
  isPairedCallTimeout,
  showUnconfirmedPairedChange,
} from '../paired-call-timeout';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { pendingEagerChatCreation } from '../hydration';
import { newChatPluginDefaultsStamp } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { splitWorktreeKey, worktreeKey } from '../utils';
import {
  selectChildToolLiveness,
  useLiveBackgroundTaskStore,
} from '../../liveBackgroundTaskStore';
import { getChatToastAttribution } from '../notifications';
import { recordWorktreeChatTouch } from '../hydration';
import {
  getWorktreeChatContext,
  resolveSendMessageTargetTab,
  updateCapturedChatTab,
} from '../context';
import { activeChatSelection } from '../active-chat-selection';
import {
  type ChatMessage,
  type ChatTab,
  type QueuedChatDispatchOptions,
  type QueuedChatMessage,
  type SendingLease,
  type SendMessageDispatchOptions,
  type WorktreeChatState,
} from '../types';
import {
  createSendingLease,
  expireSendingLease,
  hasPendingSendingLease,
  withoutSendingLease,
} from '../canonical-changes';
import { tagStatusWrite } from '../runtime-divergence';
import {
  armCloudStopRetry,
  cloudStopPromptId,
  presentedCloudStop,
} from '../cloud-stop';
import {
  appendTerminalPromptToTab,
  dropSentTerminalPrompt,
  isTerminalPromptSettled,
  noteTerminalPromptHandedOver,
  noticeUnsentTerminalPrompts,
  queueKeptTerminalPrompt,
  retryKeptTerminalPrompt,
  terminalClearStep,
  terminalPromptRefusal,
} from '../kept-terminal-prompts';
import { chatStoreApi } from '../store-ref';
import { withCommandFailedNotice } from '../chat-state-notices';
import {
  useWorkspaceContextStore,
  resolveSendIdentity,
} from '../../workspaceContextStore';
import type {
  ChatActivePlanContext,
  ChatResumeStoppedTurnResult,
  ChatSendAuthRefusal,
  ChatSendMessageRequest,
  ChatSendMessageResult,
  ChatSendRefusal,
  PendingSystemInstruction,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  presentableStoppedTurnResume,
  STOPPED_TURN_RESUME_FAILED_MESSAGE,
  STOPPED_TURN_RESUME_STALE_MESSAGE,
} from '../stopped-turn-resume';
import {
  appendQueuedMessageToTab,
  chatTabHasConversationContent,
  clearUsageLimitBannerForDispatchedUserMessage,
  createEmptyTab,
  getDefaultPlugins,
  isClaudeTerminalBackedChatTab,
  isEditableChatTab,
  resolveTabProviderType,
  firstMessageTitlePatch,
  toQueuedDispatchOptions,
  usesStampedChatDefault,
  WATCHER_TERMINAL_ONLY_MESSAGE,
} from '../tab-utils';
import {
  resolveDefaultChatInterfaceMode,
  resolveDeferredToolsAllowedDefault,
  configuredBotStartSelection,
  resolveTabDefaults,
  resolveLaneForTarget,
  resolveBillingSeed,
} from '../defaults';
import { sanitizePluginSelectionsWithCachedSupport } from '../plugin-provider-support';
import {
  getEffectiveClaudeChatInterfaceMode,
  getPersistedClaudeChatInterfaceMode,
} from '@/lib/claude-tui-chats';
import {
  ClaudeTerminalLaunchError,
  DEFAULT_APP_ADVISOR_MODEL,
  getExecutionHarnessForModel,
  getProviderForModel,
  isTerminalBackedInterfaceMode,
  OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import {
  isChatScopeCommandBlocked,
  isScopeRevisionedLive,
  waitForChatScopeLive,
} from './revisioned';
import {
  CHAT_MESSAGE_SEND_FAILED_TITLE,
  CHAT_REPOSITORY_FAILED_TITLE,
  CHAT_VIEW_FAILED_TITLE,
} from '../revisioned-copy';
import {
  unacceptedTurnTimerId,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';
import { resolveClaudeForkResume } from '@canopy/agent-transcript/lib/claude-fork-resume';
import { getLockedHarness } from '@/lib/chatProviderLock';
import {
  keepSendsBeingStopped,
  sendWithStoppedCopy,
} from '@/lib/stoppedSendCopies';
import {
  requestTabDiscovery,
  resolveDiscoveryProviderType,
} from '../discovery';
import {
  attachmentPromptContextsForPaths,
  buildAttachmentPromptContexts,
  uniqueAttachmentPaths,
} from '../attachments';
import {
  chatFailurePlace,
  raiseActionFailureOnScreen,
} from '../../actionFailureStore';
import { useGitHubStore } from '../../githubStore';
import { useProjectsStore } from '../../projectsStore';
import { readRemoteControlContext } from '../../remoteControlStore';
import { composerRunFor, newComposerMessageId, nextMsgId } from '../ids';
import {
  buildClaudeTerminalPromptText,
  canSendToClaudeTerminalState,
  writeClaudeTerminalClearSequence,
  writeClaudeTerminalPrompt,
} from '../claudeTerminalPrompt';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import {
  type ClaudeTerminalClientState,
  useClaudeTerminalStore,
} from '@/stores/claudeTerminalStore';
import {
  resolveNativeSendSdkSessionId,
  scheduleTaskBranchNamingFromInitialInput,
  shouldEmitNewChatStartedWatcher,
  shouldStartFreshNativeAppAdvisorSessionAfterTerminal,
} from '../tab-lifecycle';
import { copilotServiceRefusal } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { extractIpcErrorMessage, extractIpcErrorName } from '@/lib/errors';
import {
  appendConsumedClaudeTerminalInitialPrompt,
  endClaudeTerminalSend,
} from '../terminal-runtime';
import {
  clearPendingPlanExitForChat,
  clearPendingSystemInstructionsFromTab,
  consumePendingSystemInstructionsFromTab,
  retiresSupersededPlanExit,
} from '../plan-utils';
import { brandText } from '@/lib/brand';
import { isCoworkChatTarget } from '@/lib/cowork';
import { closeOpenToolUseBlocks, completeTurnTimer } from '../event-transforms';
import { isCodexMissingRolloutResumeError } from '../turn-events';
import {
  spendFreshSessionChoice,
  startsFreshSession,
  takeFreshSessionChoice,
} from '../fresh-session-choice';
import { getRecoverableLastUserMessage } from '../messages';
import { staleSessionTabPatch } from '../stale-session-detection';
import { toPersistedTab } from '../persisted-tabs';
import { isRetiredPlanChatScope } from '../plan-explore-registry';
import { RETIRED_PLAN_CHAT_MESSAGE } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import {
  applyResolvedApprovalModeForNewTab,
  approvalDefaultCacheKey,
  pendingProvisionalApprovalMode,
} from '../approval-defaults';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatMessagingSlice } from '../state';
import type { ChatCommandDisposition } from '../revisioned-commands';
import type { ChatBannerTarget } from '../../aiCreditsBannerStore';
import { isRendererGuestPrincipalHydrated } from '../../billingLaneRuntime';
import { pendingApprovalModeTransitions } from './approvals';
import { useOllamaConnectionBannerStore } from '../../ollamaConnectionBannerStore';
import { useAppAdvisorWatchersStore } from '../../appAdvisorWatchersStore';
import { usePipelineRunsStore } from '../../pipelineRunsStore';
import {
  projectAgentArtifacts,
  selectPersistableCarryReceipts,
  selectWatchedCarryReceipts,
} from '@/components/chat/agent-artifact-projection';
import type { AgentArtifactCarryReceiptV1 } from '@canopy/desktop-shared/types/agent-artifacts';
import { MAX_PENDING_CLAUDE_TERMINAL_WATCHER_MESSAGES } from '../pendingClaudeTerminalWatchers';
import {
  adoptableProvisionalFirstSend,
  isProvisionalFirstSendAdmissionPending,
  handOffProvisionalFirstSendToQueue,
  cancelProvisionalFirstSendQueue,
  failProvisionalFirstSendOnTab,
  presentProvisionalFirstSendOnTab,
  retryFailedProvisionalFirstSendOnTab,
  withdrawProvisionalFirstSendFromTab,
  rejectUndispatchedProvisionalFirstSend,
  withoutOwnPresentedFirstSend,
} from '../provisional-first-send';
import {
  type ChatBackendCancelResult,
  chatBackendFor,
  localChatBackend,
  ignoreUnavailable,
  isCapabilityUnavailable,
} from '../backend';
import { trackChatCommand } from '../in-flight-chat-commands';
import { selectionSaveSettled } from '../web-core/selection-saves';
import { taskCreationSettled } from '../web-core/task-creations';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  PairedAccountCheckTimeoutError,
  PairedSendStoppedError,
  dispatchPairedSend,
  dispatchPairedStop,
} from '../paired-computer';
import { pairedSessionOverForProject } from '../paired-computer/connection-store';
import { mintFenceTokenFor } from '../paired-computer/dispatch-fence';
import { isWebCoreScope } from '@/lib/chat-authority';
import { pressBilling, shownBillingSource } from '@/lib/pressedBilling';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import { steerIntentForLiveTurn } from '@canopy/app-state';
import {
  WEB_CORE_SEND_UNKNOWN_NOTICE,
  WebCoreSendRefusedError,
  WebCoreSendUnknownError,
  isAccountChangedRefusal,
} from '../web-core/send-refusal';
import {
  bindWebCoreSend,
  bindWebCoreSendAccount,
  pressedWebCorePrincipal,
} from '../web-core/send-binding';
import {
  attachCloudSendCommand,
  attachCloudSendPress,
  isCloudSendPressed,
  pressCloudSend,
  releaseUnclaimedCloudSend,
} from '../web-core/send-order';
import { useWebCoreStartingTurnStore } from '../web-core/starting-turns';
import {
  accountOf,
  followsLocalSend,
  handOverToTerminal,
  holdLeavingSend,
  isLostReply,
  noteLostReply,
  releaseLeavingSend,
  rememberRefusal,
  settleSentDraft,
} from '../local-refusal';
import { keepLostReplyText, returnRefusedText } from '@/lib/chatDraftInbox';
import { revokeLocalSendNotice } from '../../toastStore';
import {
  localSendOwner,
  ownsLocalSend,
  watchLocalSendOwner,
} from '../local-send-owner';
import {
  LOCAL_DELIVERY_UNKNOWN,
  TURN_NOT_STARTED,
  isPersonalSend,
  isSameChat,
  clearAcceptedQueuedComposerAttachments,
  retainUnconfirmedSend,
  retireRemovedPendingTurn,
  withdrawQueuedSends,
} from '../optimistic-presentation';
import { liveReplyKey } from '../web-core/live-replies';

function isWebCoreSendRefusal(error: unknown): boolean {
  return (
    error instanceof WebCoreSendRefusedError ||
    (!(error instanceof CoreCoworkRequestError) &&
      isCapabilityUnavailable(error))
  );
}

const ACCEPTED_AGENT_SENDER_UNREACHABLE_MESSAGE =
  'The agent that sent this message can no longer reach this chat.';

interface NativeSendPreparation {
  cancelled: boolean;
  dispatched: boolean;
}
const pendingNativeSends = new Map<string, Set<NativeSendPreparation>>();
function nativeSendKey(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export function scheduleSendingLeaseExpiry(
  key: string,
  chatId: string,
  lease: SendingLease,
): void {
  setTimeout(
    () => {
      chatStoreApi().setState((state) => {
        const worktreeChats = expireSendingLease(
          state.worktreeChats,
          key,
          chatId,
          lease.userMessageId,
          Date.now(),
        );
        return worktreeChats === state.worktreeChats
          ? state
          : { worktreeChats };
      });
    },
    Math.max(0, lease.deadline - Date.now()),
  );
}

function releaseSendingLease(
  key: string,
  chatId: string,
  userMessageId: string,
): void {
  chatStoreApi().setState((state) => {
    const wc = state.worktreeChats[key];
    const tab = wc?.tabs.find((candidate) => candidate.id === chatId);
    if (!wc || tab?.sendingLease?.userMessageId !== userMessageId) {
      return state;
    }
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...wc,
          tabs: wc.tabs.map((candidate) =>
            candidate.id === chatId
              ? withoutSendingLease(candidate, userMessageId)
              : candidate,
          ),
        },
      },
    };
  });
}

function hasQueuedAcceptedInput(
  tab: ChatTab,
  acceptedInputId: string | undefined,
): boolean {
  return (
    acceptedInputId !== undefined &&
    tab.queuedMessages.some(
      (message) => message.dispatchOptions?.acceptedInputId === acceptedInputId,
    )
  );
}

function qualifyingArtifactCarry(
  tab: ChatTab,
  destination: { projectId: string; worktreeId: string; chatId: string },
): readonly AgentArtifactCarryReceiptV1[] {
  const { chatInitiatedPipelineRuns } = projectAgentArtifacts(tab.messages);
  return selectPersistableCarryReceipts(
    selectWatchedCarryReceipts(
      chatInitiatedPipelineRuns,
      usePipelineRunsStore.getState().summaries,
      useAppAdvisorWatchersStore.getState().watchers,
      destination,
    ),
    chatInitiatedPipelineRuns,
  );
}

function authDependencyRefusalMessage(
  refusal: ChatSendAuthRefusal,
  refusedAt: number,
): ChatMessage {
  return {
    id: nextMsgId(),
    role: 'system',
    blocks: [
      {
        type: 'text',
        text: refusal.message,
        authFailures: [...refusal.failures],
      },
    ],
    timestamp: refusedAt,
  };
}

interface AuthDependencyRefusalOptions {
  owner?: number;
  timerId?: string;
  failTab: boolean;
  startsNewTrackedChat?: boolean;
  returnedId?: string;
}

function sendRefusalText({ code, message }: ChatSendRefusal): string {
  return copilotServiceRefusal(code, message)?.message ?? message;
}

function applyAuthDependencyRefusal(
  set: (updater: (state: ChatState) => Partial<ChatState> | ChatState) => void,
  key: string,
  chatId: string,
  refusal: ChatSendAuthRefusal,
  options: AuthDependencyRefusalOptions,
): void {
  const refusedAt = Date.now();
  set((state) => {
    const wc = state.worktreeChats[key];
    if (!wc) return state;
    const tabs = wc.tabs.map((tab) => {
      if (tab.id !== chatId) return tab;
      const refusalMessage = authDependencyRefusalMessage(refusal, refusedAt);
      rememberRefusal(refusalMessage, options.owner);
      const returned =
        options.returnedId === undefined
          ? {}
          : { sendRefusal: refusal.message };
      if (!options.failTab) {
        return {
          ...tab,
          ...returned,
          messages: [...tab.messages, refusalMessage],
        };
      }
      const { projectId, worktreeId } = splitWorktreeKey(key);
      const completedMessages = closeOpenToolUseBlocks(
        completeTurnTimer(
          options.returnedId === undefined
            ? tab.messages
            : tab.messages.filter(
                ({ id }) => id !== options.returnedId && id !== options.timerId,
              ),
          refusedAt,
        ),
        {
          liveness: selectChildToolLiveness(
            useLiveBackgroundTaskStore.getState(),
            projectId,
            worktreeId,
            chatId,
          ),
          codexRootThreadId: tab.sdkSessionId,
        },
      );
      const timer = completedMessages.find((row) => row.id === options.timerId);
      if (timer) rememberRefusal(timer, options.owner);
      const refusedTab: ChatTab = {
        ...tab,
        ...returned,
        status: 'error',
        error: refusal.message,
        messages: [...completedMessages, refusalMessage],
        lastTurnWasResumeAttempt: undefined,
      };
      if (options.startsNewTrackedChat === true) {
        delete refusedTab.newChatStartedWatcherFiredAt;
        refusedTab.newChatStartedWatcherPending = true;
      }
      return refusedTab;
    });
    const updated: WorktreeChatState = { ...wc, tabs };
    return { worktreeChats: { ...state.worktreeChats, [key]: updated } };
  });
}

function refuseRetiredPlanChatSend(
  projectId: string,
  options: SendMessageDispatchOptions | undefined,
): boolean {
  if (!isRetiredPlanChatScope(projectId)) return false;
  options?.onPreDispatchRejected?.();
  if (options?.throwOnDispatchFailure === true) {
    throw new Error(RETIRED_PLAN_CHAT_MESSAGE);
  }
  return true;
}

const turnNotStarted = (error: unknown): boolean =>
  extractIpcErrorName(error) === 'TurnWorkerUnavailableError';

function isOllamaUnavailableIpcError(error: unknown): boolean {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  return raw.includes(`${OLLAMA_SERVER_UNAVAILABLE_ERROR_NAME}:`);
}

function waitForPendingApprovalModeTransitions(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<void> | undefined {
  const provisional = pendingProvisionalApprovalMode(
    { projectId, worktreeId },
    chatId,
  );
  if (!provisional) {
    return pendingApprovalModeTransitions(projectId, worktreeId, chatId);
  }
  return provisional.then(() =>
    pendingApprovalModeTransitions(projectId, worktreeId, chatId),
  );
}

async function prepareTerminalActivePlanInstruction(
  scope: { projectId: string; worktreeId: string },
  activePlan: ChatActivePlanContext,
): Promise<PendingSystemInstruction | undefined> {
  try {
    const response = await chatBackendFor(
      scope,
    ).chat.preparePlanFileSystemInstruction({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      planId: activePlan.planId,
      purpose: 'active-plan',
      ...(activePlan.viewedRevisionNumber !== undefined
        ? { viewedRevisionNumber: activePlan.viewedRevisionNumber }
        : {}),
    });
    return response.instruction;
  } catch {
    return undefined;
  }
}

function terminalPromptSystemInstructions(
  tabInstructions: PendingSystemInstruction[] | undefined,
  activePlan: ChatActivePlanContext | undefined,
  activePlanInstruction: PendingSystemInstruction | undefined,
): PendingSystemInstruction[] | undefined {
  if (
    !activePlan ||
    !activePlanInstruction ||
    tabInstructions?.some(
      (instruction) =>
        instruction.id === `plan-file-location:${activePlan.planId}`,
    ) === true
  ) {
    return tabInstructions;
  }
  return [...(tabInstructions ?? []), activePlanInstruction];
}

function updateChatTab(
  state: ChatState,
  key: string,
  chatId: string,
  updater: (tab: ChatTab) => ChatTab,
): Partial<ChatState> | ChatState {
  const scope = state.worktreeChats[key];
  if (!scope) return state;
  let changed = false;
  const tabs = scope.tabs.map((tab) => {
    if (tab.id !== chatId) return tab;
    const next = updater(tab);
    changed ||= next !== tab;
    return next;
  });
  if (!changed) return state;
  return {
    worktreeChats: { ...state.worktreeChats, [key]: { ...scope, tabs } },
  };
}

function returnToKeptHookTab(
  key: string,
  tab: ChatTab | undefined,
  message: Pick<QueuedChatMessage, 'text' | 'fileReferences' | 'inputMode'>,
  options: SendMessageDispatchOptions | undefined,
): (() => boolean) | undefined {
  if (
    tab?.hookTabSave === undefined ||
    options?.onPreDispatchRejected ||
    options?.acceptedInputId ||
    options?.agentSent ||
    options?.watcherFired ||
    (options?.initiationSource ?? 'user') !== 'user'
  )
    return undefined;
  const files = options?.composerAttachmentsReserved
    ? []
    : (tab.pendingAttachments ?? []);
  const attachmentPaths = uniqueAttachmentPaths([
    ...files.map((file) => file.absolutePath),
    ...(options?.attachmentPaths ?? []),
  ]);
  const attachmentPromptContexts = attachmentPromptContextsForPaths(
    [
      ...(buildAttachmentPromptContexts(files) ?? []),
      ...(options?.attachmentPromptContexts ?? []),
    ],
    attachmentPaths,
  );
  const dispatchOptions = toQueuedDispatchOptions(options, false);
  let returned = false;
  return (): boolean => {
    if (returned) return true;
    returned =
      chatStoreApi()
        .getState()
        .worktreeChats[key]?.tabs.some(({ id }) => id === tab.id) === true;
    if (!returned) return false;
    chatStoreApi().setState((state) =>
      updateChatTab(state, key, tab.id, (entry) => ({
        ...clearAcceptedQueuedComposerAttachments(entry, files, undefined),
        queuedMessages: [
          {
            ...message,
            leftByCancelledHook: true,
            ...(attachmentPaths.length > 0 ? { attachmentPaths } : {}),
            ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
            ...(dispatchOptions ? { dispatchOptions } : {}),
          },
          ...entry.queuedMessages,
        ],
      })),
    );
    return true;
  };
}

export const STOP_FAILED_TITLE = "Couldn't stop the reply";

const TERMINAL_SEND_FAILURE_OPTIONS = {
  failureNotice: { title: CHAT_MESSAGE_SEND_FAILED_TITLE, scope: 'chat' },
} as const;

const NOT_SENT_AGAIN =
  'the chat may already have it. To send it as a new message, change its text first.';

function followLocalSendNotice(key: string, chatId: string, id: string): void {
  const unsubscribe = chatStoreApi().subscribe((current, previous) => {
    const scope = current.worktreeChats[key];
    if (scope === previous.worktreeChats[key]) return;
    const tab = scope?.tabs.find((entry) => entry.id === chatId);
    if (
      tab?.pendingQueueMessages?.some(
        (row) => row.userMessageId === id && row.localSend?.unconfirmed,
      )
    )
      return;
    unsubscribe();
    revokeLocalSendNotice(id);
  });
}

export const createMessagingSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatMessagingSlice
> = (set, get) => ({
  sendMessage: async (
    text,
    fileReferences,
    target,
    inputMode,
    options,
  ): Promise<void> => {
    if (
      options &&
      (options.acceptedInputId || options.initiationSource === 'app_advisor') &&
      !options.composerAttachmentsReserved
    ) {
      options = { ...options, composerAttachmentsReserved: true };
    }
    if (target?.chatId) {
      const { chatId: targetId } = target;
      const targetKey = worktreeKey(target);
      const onPreDispatchRejected = returnToKeptHookTab(
        targetKey,
        get().worktreeChats[targetKey]?.tabs.find(({ id }) => id === targetId),
        { text, fileReferences, inputMode },
        options,
      );
      if (onPreDispatchRejected) {
        const release = holdChatSend(targetId);
        try {
          await get().sendMessage(text, fileReferences, target, inputMode, {
            ...options,
            onPreDispatchRejected,
          });
        } finally {
          release();
        }
        return;
      }
    }
    let ownerChanged = false;
    const sameAccount = (): boolean => {
      if (ownerChanged) return false;
      if (ownsLocalSend(options?.localAccountEpoch)) return true;
      if (!ownerChanged) {
        ownerChanged = true;
        options?.onOwnerChanged?.();
        if (options?.textKeptByCaller) options.onDispatchRejected?.();
      }
      return false;
    };
    if (!sameAccount()) return;
    const cannotSubmit = (): boolean => options?.canSubmit?.() === false;
    const rejectIfObsolete = (beforeReject?: () => void): boolean => {
      if (!cannotSubmit()) return false;
      beforeReject?.();
      options?.onPreDispatchRejected?.();
      if (options?.throwOnDispatchFailure === true)
        throw new Error('Message stopped before it was sent.');
      return true;
    };
    if (rejectIfObsolete()) return;
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : activeChatSelection(get());
    if (!sel) {
      options?.onPreDispatchRejected?.();
      return;
    }
    let deliveryTracked = false;
    const notifyDispatchAccepted = (): void => {
      if (!deliveryTracked) {
        deliveryTracked = true;
        trackProductEvent('Chat message sent', {
          initiation_source: options?.initiationSource ?? 'user',
          has_file_references: (fileReferences?.length ?? 0) > 0,
          has_attachments: (options?.attachmentPaths?.length ?? 0) > 0,
          agent_sent: options?.agentSent !== undefined,
          cloud_chat: isWebCoreScope(sel.projectId),
        });
      }
      options?.onDispatchAccepted?.();
    };
    const pairedFence = options?.pairedFence;
    if (isPairedComputerId(sel.projectId)) {
      if (pairedFence === undefined) {
        options?.onPreDispatchRejected?.();
        return;
      }
      if (!pairedFence.isCurrent()) return;
    }
    const pairedFenceMoved = (): boolean =>
      pairedFence !== undefined && !pairedFence.isCurrent();
    const accountEpoch =
      options?.localAccountEpoch ?? localSendOwner(sel.projectId);
    const local =
      pairedFence === undefined &&
      chatBackendFor(sel) === localChatBackend() &&
      accountEpoch !== undefined &&
      readRemoteControlContext().mode === 'local';
    const keptOwner =
      options?.acceptedInputId === undefined
        ? undefined
        : options.localAccountEpoch;
    const keptOwnerLeft = (): boolean =>
      keptOwner !== undefined && !sameAccount();
    const heldAtPress =
      options?.localAccountEpoch !== undefined && !options.textKeptByCaller;
    if (local && options?.localAccountEpoch === undefined)
      options = { ...options, localAccountEpoch: accountEpoch };
    let stamp: number | null | undefined =
      useWorkspaceContextStore.getState().identityGeneration;
    if (local && accountEpoch !== undefined && stamp === null) {
      stamp = await resolveSendIdentity(accountEpoch);
      if (!sameAccount()) return;
      if (stamp === null) {
        options?.onPreDispatchRejected?.();
        if (options?.throwOnDispatchFailure)
          throw new Error('Workspace identity unavailable.');
        return;
      }
    }
    if (local && isLostReply(options?.userMessageId)) {
      options?.onPreDispatchRejected?.();
      const key = worktreeKey(sel);
      const chatId = target?.chatId ?? get().worktreeChats[key]?.activeTabId;
      if (chatId !== undefined)
        set((state) =>
          updateChatTab(state, key, chatId, (tab) => ({
            ...tab,
            sendRefusal: NOT_SENT_AGAIN,
          })),
        );
      return;
    }
    const answerCallerAfterSignIn = (accepted: boolean): void => {
      const owner = options?.localAccountEpoch;
      if (
        ownerChanged ||
        !options?.textKeptByCaller ||
        ownsLocalSend(owner) ||
        !followsLocalSend(owner)
      )
        return;
      ownerChanged = true;
      if (accepted) notifyDispatchAccepted();
      else options.onDispatchRejected?.();
    };
    const tellingCaller = (
      sending: Promise<ChatSendMessageResult>,
    ): Promise<ChatSendMessageResult> =>
      options?.textKeptByCaller
        ? sending.then(
            (result) => {
              answerCallerAfterSignIn(
                !result?.ownerChanged &&
                  !result?.refusedAuthDependencies &&
                  !result?.refusedSend &&
                  !result?.watcherDeliveryHeld,
              );
              return result;
            },
            (error: unknown) => {
              answerCallerAfterSignIn(false);
              throw error;
            },
          )
        : sending;
    let localDispatchStarted = false;
    let dispatchedAccount: string | undefined;
    const sendToBackend = (
      req: ChatSendMessageRequest,
    ): Promise<ChatSendMessageResult> =>
      pairedFence !== undefined
        ? dispatchPairedSend(pairedFence, req)
        : chatBackendFor(sel) === localChatBackend()
          ? tellingCaller(
              sendWithStoppedCopy(req, () => {
                localDispatchStarted =
                  readRemoteControlContext().mode === 'local';
                if (accountEpoch !== undefined)
                  dispatchedAccount = accountOf(accountEpoch);
                releaseLeavingSend(req.userMessageId);
                return localChatBackend().chat.sendMessage({
                  ...req,
                  ...(localDispatchStarted && {
                    composerOwner: stamp ?? undefined,
                    ...composerRunFor(req.userMessageId),
                  }),
                });
              }),
            )
          : chatBackendFor(sel).chat.sendMessage(req);
    const statesBilling =
      !isWebCoreScope(sel.projectId) && !isPairedComputerId(sel.projectId);
    const takePress = (pressed: ChatTab): void => {
      if (!statesBilling || pressed.kind === 'file') return;
      const pressedBilling = pressBilling(
        pressed,
        options?.pressedBilling?.displayed ??
          options?.shownBillingSource ??
          shownBillingSource({ ...sel, chatId: pressed.id }),
      );
      if (pressedBilling) options = { ...options, pressedBilling };
    };
    const pressScope = get().worktreeChats[worktreeKey(sel)];
    const pressedTab = pressScope?.tabs.find(
      (entry) => entry.id === (target?.chatId ?? pressScope.activeTabId),
    );
    if (pressedTab && !options?.pressedBilling) takePress(pressedTab);
    if (isWebCoreScope(sel.projectId)) {
      if (!ownsLocalSend(options?.webCoreAccountEpoch)) {
        options?.onOwnerChanged?.();
        return;
      }
      if (options?.webCoreAccountEpoch === undefined) {
        const webCorePrincipalId =
          options?.webCorePrincipalId ?? pressedWebCorePrincipal();
        options = {
          ...options,
          webCoreAccountEpoch: useWorkspaceContextStore.getState().accountEpoch,
          ...(webCorePrincipalId === undefined ? {} : { webCorePrincipalId }),
        };
      }
    }
    if (refuseRetiredPlanChatSend(sel.projectId, options)) return;

    if (isChatScopeCommandBlocked(get(), sel.projectId, sel.worktreeId)) {
      const refreshed = await waitForChatScopeLive(
        sel.projectId,
        sel.worktreeId,
      );
      if (!sameAccount()) return;
      if (!refreshed) {
        options?.onPreDispatchRejected?.();
        return;
      }
    }

    const eagerKey = worktreeKey(sel);
    const eagerScope = get().worktreeChats[eagerKey];
    let eagerTab = eagerScope?.tabs.find(
      (entry) => entry.id === (target?.chatId ?? eagerScope.activeTabId),
    );
    const presentedUserMessageId = options?.userMessageId;
    const hasContentBeyondEcho = (tab: ChatTab): boolean =>
      chatTabHasConversationContent(
        withoutOwnPresentedFirstSend(tab, presentedUserMessageId),
      );
    const presentedSync = { presentedUserMessageId };
    if (
      eagerScope &&
      (!eagerTab ||
        (eagerTab.kind !== 'file' &&
          !eagerTab.readOnly &&
          eagerTab.status === 'idle' &&
          !hasContentBeyondEcho(eagerTab) &&
          usesStampedChatDefault(eagerTab)))
    ) {
      const settled = await get().settleAntigravityDefault(sel.projectId);
      if (!sameAccount()) return;
      if (settled === null) {
        options?.onPreDispatchRejected?.();
        return;
      }
      if (settled && eagerTab) {
        const capturedTarget = { ...sel, chatId: eagerTab.id };
        await get().syncActiveEmptyTabToDefaults(capturedTarget, presentedSync);
        if (!sameAccount()) return;
        target = capturedTarget;
        eagerTab = get().worktreeChats[eagerKey]?.tabs.find(
          (entry) => entry.id === capturedTarget.chatId,
        );
        if (!eagerTab) {
          options?.onPreDispatchRejected?.();
          return;
        }
      }
    }
    const replacement = options?.replaceFailedFirstSend;
    if (replacement && eagerTab?.provisionalFirstSend?.phase === 'failed') {
      const replacementChatId = eagerTab.id;
      set((state) =>
        updateChatTab(state, eagerKey, replacementChatId, (tab) =>
          withdrawProvisionalFirstSendFromTab(
            tab,
            replacement.userMessageId,
            replacement.failureId,
          ),
        ),
      );
      eagerTab = get().worktreeChats[eagerKey]?.tabs.find(
        (entry) => entry.id === replacementChatId,
      );
    }
    if (
      isProvisionalFirstSendAdmissionPending(eagerTab) &&
      eagerTab?.provisionalFirstSend?.userMessageId !== options?.userMessageId
    ) {
      options?.onPreDispatchRejected?.();
      return;
    }
    if (
      adoptableProvisionalFirstSend(eagerTab, options?.userMessageId)?.phase ===
        'dispatched' ||
      eagerTab?.pendingUserMessages?.some(
        (row) =>
          row.id === options?.userMessageId && row.localSend?.unconfirmed,
      ) ||
      eagerTab?.pendingQueueMessages?.some(
        (row) => row.userMessageId === options?.userMessageId,
      )
    ) {
      return;
    }
    if (
      isBotProjectId(sel.projectId) &&
      eagerTab &&
      eagerTab.status === 'idle' &&
      eagerTab.queuedMessages.length === 0 &&
      !hasContentBeyondEcho(eagerTab) &&
      eagerTab.modelExplicitlyChosen !== true &&
      eagerTab.billingExplicitlyChosen !== true &&
      eagerTab.interfaceMode !== 'claude-code' &&
      (eagerTab.model === undefined ||
        eagerTab.model === eagerTab.defaultStampModel)
    ) {
      const defaults = await get().ensureModelDefaultsLoaded();
      if (!sameAccount()) return;
      if (
        configuredBotStartSelection(defaults).model ===
        DEFAULT_APP_ADVISOR_MODEL
      ) {
        const lane = resolveLaneForTarget(sel.projectId, defaults);
        if (
          lane?.outcome !== 'resolved' ||
          lane.provisional ||
          (lane.lane === 'ai-credits' && !isRendererGuestPrincipalHydrated())
        ) {
          options?.onPreDispatchRejected?.();
          return;
        }
        await get().syncActiveEmptyTabToDefaults(undefined, presentedSync);
        if (!sameAccount()) return;
        const currentTab = get().worktreeChats[eagerKey]?.tabs.find(
          (entry) => entry.id === eagerTab.id,
        );
        if (
          currentTab?.model === undefined ||
          currentTab.model !== resolveTabDefaults(sel.projectId, defaults).model
        ) {
          options?.onPreDispatchRejected?.();
          return;
        }
      }
    }
    const unstampedTab = eagerTab
      ? get().worktreeChats[eagerKey]?.tabs.find(
          (entry) => entry.id === eagerTab?.id,
        )
      : undefined;
    if (
      unstampedTab &&
      unstampedTab.kind !== 'file' &&
      !unstampedTab.readOnly &&
      unstampedTab.model === undefined &&
      unstampedTab.executionHarnessExplicitlyChosen !== true &&
      unstampedTab.status === 'idle' &&
      unstampedTab.queuedMessages.length === 0 &&
      !hasContentBeyondEcho(unstampedTab)
    ) {
      await get().syncActiveEmptyTabToDefaults(
        {
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId: unstampedTab.id,
        },
        presentedSync,
      );
    }

    if (!sameAccount() || rejectIfObsolete()) return;
    if (eagerTab?.pendingInitialCreation) {
      const userMessageId = options?.userMessageId ?? newComposerMessageId();
      options = { ...options, userMessageId };
      const alreadyPresented =
        adoptableProvisionalFirstSend(eagerTab, userMessageId) !== undefined;
      const pendingMessage: NonNullable<
        ChatTab['pendingUserMessages']
      >[number] = {
        ...(local
          ? {
              localSend: {
                ...(isPersonalSend(options, inputMode) && {
                  personal: true as const,
                }),
                ...(options.textKeptByCaller && {
                  textKeptByCaller: true as const,
                }),
              },
            }
          : {}),
        id: userMessageId,
        role: 'user',
        timestamp: Date.now(),
        blocks: [
          ...(fileReferences?.length
            ? [{ type: 'file_references', references: fileReferences } as const]
            : []),
          { type: 'text', text },
        ],
        ...(options.attachmentPaths
          ? { attachmentPaths: options.attachmentPaths }
          : {}),
      };
      set((state) => {
        const scope = state.worktreeChats[eagerKey];
        if (!scope || alreadyPresented) return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [eagerKey]: {
              ...scope,
              tabs: scope.tabs.map((entry) =>
                entry.id === eagerTab.id
                  ? {
                      ...entry,
                      messages: [...entry.messages, pendingMessage],
                      pendingTurn: entry.pendingTurn ?? {
                        userMessageId,
                        timerMessage: {
                          id: nextMsgId(),
                          role: 'system',
                          timestamp: pendingMessage.timestamp,
                          blocks: [
                            {
                              type: 'turn_timer',
                              startedAt: pendingMessage.timestamp,
                              completedAt: null,
                            },
                          ],
                        },
                      },
                      pendingUserMessages: [
                        ...(entry.pendingUserMessages ?? []),
                        pendingMessage,
                      ],
                    }
                  : entry,
              ),
            },
          },
        };
      });
      const withdrawProvisionalEcho = (): void => {
        set((state) => {
          const scope = state.worktreeChats[eagerKey];
          if (!scope) return state;
          let changed = false;
          const tabs = scope.tabs.map((entry) => {
            if (entry.id !== eagerTab.id) return entry;
            const messages = entry.messages.filter(
              (message) => message !== pendingMessage,
            );
            const ownsProvisionalTurn =
              entry.pendingUserMessages?.includes(pendingMessage) === true;
            const remainingPending = (entry.pendingUserMessages ?? []).filter(
              (message) => message !== pendingMessage,
            );
            const pendingTurn =
              ownsProvisionalTurn &&
              entry.pendingTurn?.userMessageId === userMessageId
                ? undefined
                : entry.pendingTurn;
            if (
              messages.length === entry.messages.length &&
              remainingPending.length ===
                (entry.pendingUserMessages ?? []).length &&
              pendingTurn === entry.pendingTurn
            ) {
              return entry;
            }
            changed = true;
            return {
              ...entry,
              messages,
              pendingTurn,
              pendingUserMessages: remainingPending.length
                ? remainingPending
                : undefined,
            };
          });
          if (!changed) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [eagerKey]: { ...scope, tabs },
            },
          };
        });
      };
      let dispatched = false;
      try {
        const ready = await pendingEagerChatCreation({
          ...sel,
          chatId: eagerTab.id,
        });
        if (!sameAccount()) return;
        if (!ready) {
          options?.onPreDispatchRejected?.();
          return;
        }
        dispatched = true;
        const originalOptions = options;
        await get().sendMessage(
          text,
          fileReferences,
          { ...sel, chatId: eagerTab.id },
          inputMode,
          {
            ...originalOptions,
            ...(originalOptions.acceptedInputId !== undefined && {
              localAccountEpoch: keptOwner,
            }),
            ...(!alreadyPresented ? { eagerEcho: pendingMessage } : {}),
            onPreDispatchRejected: (refusal) => {
              dispatched = false;
              return originalOptions.onPreDispatchRejected?.(refusal);
            },
            onQueuedWithoutDispatch: (queue) => {
              dispatched = false;
              withdrawProvisionalEcho();
              originalOptions.onQueuedWithoutDispatch?.(queue);
            },
            onDispatchUncertain: () => {
              withdrawProvisionalEcho();
              originalOptions.onDispatchUncertain?.();
            },
            onDispatchRejected: (refusal) => {
              dispatched = false;
              withdrawProvisionalEcho();
              originalOptions.onDispatchRejected?.(refusal);
            },
          },
        );
      } finally {
        set((state) => {
          const scope = state.worktreeChats[eagerKey];
          if (!scope) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [eagerKey]: {
                ...scope,
                tabs: scope.tabs.map((entry) =>
                  entry.id === eagerTab.id &&
                  entry.pendingUserMessages?.includes(pendingMessage)
                    ? {
                        ...entry,
                        messages: dispatched
                          ? entry.messages
                          : entry.messages.filter(
                              (message) => message !== pendingMessage,
                            ),
                        pendingTurn:
                          entry.pendingTurn?.userMessageId === userMessageId
                            ? undefined
                            : entry.pendingTurn,
                        pendingUserMessages: entry.pendingUserMessages.filter(
                          (message) => message !== pendingMessage,
                        ),
                      }
                    : entry,
                ),
              },
            },
          };
        });
      }
      return;
    }

    const presentedSubmission = adoptableProvisionalFirstSend(
      get().worktreeChats[eagerKey]?.tabs.find(
        (entry) => entry.id === eagerTab?.id,
      ),
      options?.userMessageId,
    );
    if (presentedSubmission?.dispatchClaimed) return;
    if (presentedSubmission?.phase === 'preparing' && eagerTab) {
      set((state) =>
        updateChatTab(state, eagerKey, eagerTab.id, (entry) =>
          entry.provisionalFirstSend &&
          entry.provisionalFirstSend.userMessageId === options?.userMessageId
            ? {
                ...entry,
                provisionalFirstSend: {
                  ...entry.provisionalFirstSend,
                  dispatchClaimed: true,
                },
              }
            : entry,
        ),
      );
    }

    if (isBotProjectId(sel.projectId) && options?.assistantMode === undefined) {
      options = { ...(options ?? {}), assistantMode: 'app-advisor' };
    }

    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    if (!wc) {
      options?.onPreDispatchRejected?.();
      return;
    }
    recordWorktreeChatTouch(key);

    const resolution = resolveSendMessageTargetTab(
      wc,
      target ? { chatId: target.chatId } : undefined,
    );
    if (resolution.kind === 'abort') {
      options?.onPreDispatchRejected?.();
      return;
    }

    let chatId: string;
    let tab: ChatTab;
    if (resolution.kind === 'existing') {
      chatId = resolution.chatId;
      tab = resolution.tab;
      if (resolution.shouldSwitchTab) {
        get().switchTab(resolution.chatId, sel);
      }
    } else {
      const rawPluginDefaults = getDefaultPlugins(
        sel.projectId,
        sel.worktreeId,
        get().worktreeDefaultPlugins,
      );
      const {
        model: defaultModel,
        providerType: defaultProviderType,
        thinkingLevel: defaultThinking,
        modelConfig: defaultModelConfig,
      } = resolveTabDefaults(sel.projectId, get().modelDefaults);
      const pluginDefaults = sanitizePluginSelectionsWithCachedSupport(
        rawPluginDefaults,
        defaultModel ? getProviderForModel(defaultModel) : undefined,
      );
      const createdTab = createEmptyTab({
        pluginSelections: pluginDefaults,
        model: defaultModel,
        defaultStampModel: defaultModel,
        thinkingLevel: defaultThinking,
        defaultChatInterfaceMode: resolveDefaultChatInterfaceMode(
          sel.projectId,
          get().modelDefaults,
        ),
        modelConfig: defaultModelConfig,
        providerTypeHint: defaultProviderType,
        fastModeExplicit: typeof defaultModelConfig?.fastMode === 'boolean',
        deferredToolsAllowed: resolveDeferredToolsAllowedDefault(
          sel.projectId,
          sel.worktreeId,
          get().deferredToolsDefaults,
        ),
        billingSeed: resolveBillingSeed(get().modelDefaults, sel.projectId),
        ...newChatPluginDefaultsStamp(sel.projectId),
      });
      takePress(createdTab);

      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;
        const updated: WorktreeChatState = {
          tabs: [...currentWc.tabs, createdTab],
          activeTabId: createdTab.id,
        };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      requestTabDiscovery({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId: createdTab.id,
        pluginSelections: createdTab.pluginSelections,
        providerType: resolveDiscoveryProviderType(createdTab),
      });
      await applyResolvedApprovalModeForNewTab(sel, createdTab.id, set, get);

      chatId = createdTab.id;
      tab =
        get().worktreeChats[key]?.tabs.find(
          (candidate) => candidate.id === createdTab.id,
        ) ?? createdTab;
    }

    if (!sameAccount()) return;
    options?.onTargetResolved?.({ ...sel, chatId });

    const initialApprovalModeTransitions =
      waitForPendingApprovalModeTransitions(
        sel.projectId,
        sel.worktreeId,
        chatId,
      );
    try {
      if (initialApprovalModeTransitions) {
        await initialApprovalModeTransitions;
      }
    } catch {
      if (!sameAccount()) return;
      options?.onPreDispatchRejected?.();
      return;
    }
    tab =
      get().worktreeChats[key]?.tabs.find(
        (candidate) => candidate.id === chatId,
      ) ?? tab;

    if (!sameAccount() || rejectIfObsolete()) return;
    if (tab.readOnly) {
      options?.onPreDispatchRejected?.();
      return;
    }

    const isWatcherSend =
      options?.watcherDeliveryId !== undefined ||
      options?.watcherFired !== undefined;
    if (isWatcherSend && !isClaudeTerminalBackedChatTab(tab)) {
      options?.onPreDispatchRejected?.();
      if (options?.throwOnDispatchFailure === true) {
        throw new Error(WATCHER_TERMINAL_ONLY_MESSAGE);
      }
      return;
    }

    const pendingOwnId = options?.userMessageId;
    if (
      pendingOwnId &&
      tab.pendingUserMessages?.some((message) => message.id === pendingOwnId)
    ) {
      tab = {
        ...tab,
        messages: tab.messages.filter((message) => message.id !== pendingOwnId),
      };
    }

    const watcherDeliveryId = options?.watcherDeliveryId;
    const watcherUserMessageId = watcherDeliveryId
      ? `watcher-${watcherDeliveryId}`
      : undefined;
    if (
      watcherUserMessageId &&
      tab.inputDelivery?.rows.some((row) => row.id === watcherUserMessageId)
    ) {
      options?.onDispatchAccepted?.();
      return;
    }

    const executionHarnessForMessage =
      getLockedHarness(tab) ??
      (tab.executionHarnessExplicitlyChosen === true
        ? tab.executionHarness
        : undefined) ??
      (tab.model ? getExecutionHarnessForModel(tab.model) : undefined) ??
      (resolveTabProviderType(tab) === 'codex' ? 'codex' : 'claude');

    const ollamaBannerTarget: ChatBannerTarget = {
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId,
    };
    useOllamaConnectionBannerStore
      .getState()
      .clearUnavailable(ollamaBannerTarget);

    const pendingAttachments = options?.composerAttachmentsReserved
      ? []
      : (tab?.pendingAttachments ?? []);
    const userAttachmentPaths =
      pendingAttachments.length > 0
        ? pendingAttachments.map((a) => a.absolutePath)
        : [];
    const revertAttachmentPath = options?.composerAttachmentsReserved
      ? options.reservedRevertAttachmentPath
      : tab?.pendingRevertAttachmentPath;
    const combinedAttachmentPaths = revertAttachmentPath
      ? [revertAttachmentPath, ...userAttachmentPaths]
      : userAttachmentPaths;
    const combinedAttachmentPromptContexts = [
      ...(buildAttachmentPromptContexts(pendingAttachments) ?? []),
    ];
    if (options?.attachmentPaths?.length) {
      combinedAttachmentPaths.push(...options.attachmentPaths);
    }
    if (options?.attachmentPromptContexts?.length) {
      combinedAttachmentPromptContexts.push(
        ...options.attachmentPromptContexts,
      );
    }
    const uniqueCombinedAttachmentPaths = uniqueAttachmentPaths(
      combinedAttachmentPaths,
    );
    const attachmentPaths =
      uniqueCombinedAttachmentPaths.length > 0
        ? uniqueCombinedAttachmentPaths
        : undefined;
    const attachmentPromptContexts = attachmentPromptContextsForPaths(
      combinedAttachmentPromptContexts,
      attachmentPaths,
    );
    const withKeptOwner = (
      queued: QueuedChatDispatchOptions | undefined,
    ): QueuedChatDispatchOptions | undefined =>
      keptOwner === undefined
        ? queued
        : { ...queued, localAccountEpoch: keptOwner };
    const queuedDispatchOptions = withKeptOwner(
      toQueuedDispatchOptions(options),
    );
    const acceptedQueuedDispatchOptions = withKeptOwner(
      presentedSubmission
        ? {
            ...toQueuedDispatchOptions(options, false),
            userMessageId: presentedSubmission.userMessageId,
            submittedAt: presentedSubmission.submittedAt,
          }
        : toQueuedDispatchOptions(options, false),
    );

    const parksInRenderer =
      !isWebCoreScope(sel.projectId) && !isPairedComputerId(sel.projectId);
    if (parksInRenderer && tab.queuedHookPlaceholder === true) {
      if (options?.terminalPlanImplementation) {
        options.onPreDispatchRejected?.();
        return;
      }
      set((state) => {
        const currentWc = state.worktreeChats[key];
        if (!currentWc) return state;
        const updatedTabs = currentWc.tabs.map((t) =>
          t.id === chatId &&
          !hasQueuedAcceptedInput(t, options?.acceptedInputId)
            ? appendQueuedMessageToTab(
                t,
                {
                  text,
                  fileReferences,
                  attachmentPaths,
                  ...(attachmentPromptContexts
                    ? { attachmentPromptContexts }
                    : {}),
                  ...(options?.agentSent
                    ? { agentSent: options.agentSent }
                    : {}),
                  ...(acceptedQueuedDispatchOptions
                    ? { dispatchOptions: acceptedQueuedDispatchOptions }
                    : {}),
                },
                executionHarnessForMessage,
                options?.composerAttachmentsReserved === true,
              )
            : t,
        );
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...currentWc, tabs: updatedTabs },
          },
        };
      });
      options?.onDispatchAccepted?.();
      options?.onQueuedWithoutDispatch?.('renderer');
      return;
    }

    const effectiveInterfaceMode = getEffectiveClaudeChatInterfaceMode(
      tab.interfaceMode,
    );
    if (
      parksInRenderer &&
      isTerminalBackedInterfaceMode(effectiveInterfaceMode)
    ) {
      const pressEpoch = local ? options?.localAccountEpoch : undefined;
      const personalId = isPersonalSend(options, inputMode)
        ? options?.userMessageId
        : undefined;
      const stopsAtAccountChange = (): boolean =>
        options?.textKeptByCaller
          ? !sameAccount()
          : heldAtPress &&
            personalId !== undefined &&
            !ownsLocalSend(pressEpoch) &&
            followsLocalSend(pressEpoch);
      const handOver = (
        messageId: string | undefined,
      ): ((ran: boolean) => void) => {
        if (pressEpoch === undefined || messageId === undefined)
          return () => undefined;
        const letGo = handOverToTerminal(messageId);
        return (ran): void => {
          letGo();
          if (ran || ownsLocalSend(pressEpoch)) return;
          const row = get()
            .worktreeChats[key]?.tabs.find((entry) => entry.id === chatId)
            ?.queuedMessages.find(
              ({ dispatchOptions }) =>
                dispatchOptions?.userMessageId === messageId,
            );
          const { textKeptByCaller } = row?.dispatchOptions ?? options ?? {};
          set((state) =>
            updateChatTab(state, key, chatId, (entry) => ({
              ...entry,
              queuedMessages: entry.queuedMessages.filter(
                ({ dispatchOptions }) =>
                  dispatchOptions?.userMessageId !== messageId,
              ),
            })),
          );
          if (keptOwner !== undefined || !followsLocalSend(pressEpoch)) return;
          if (textKeptByCaller) {
            options?.onDispatchRejected?.();
            return;
          }
          settleSentDraft(messageId);
          returnRefusedText(
            chatId,
            text,
            useWorkspaceContextStore.getState().accountEpoch,
            fileReferences,
            attachmentPaths,
            newComposerMessageId(),
          );
        };
      };
      const terminalSubmittedAt =
        presentedSubmission?.submittedAt ?? options?.submittedAt ?? Date.now();
      const isAutoInterfaceMode = effectiveInterfaceMode === 'auto';
      const shouldScheduleAutoBranchNaming =
        isAutoInterfaceMode && !chatTabHasConversationContent(tab);
      const activePlan = options?.activePlan;
      const activePlanInstruction = activePlan
        ? await prepareTerminalActivePlanInstruction(sel, activePlan)
        : undefined;
      if (!sameAccount() || rejectIfObsolete()) return;
      const unmarkedTerminalPromptText = buildClaudeTerminalPromptText(
        text,
        fileReferences,
        attachmentPaths,
        attachmentPromptContexts,
        options?.hiddenContext,
        terminalPromptSystemInstructions(
          tab.pendingSystemInstructions,
          activePlan,
          activePlanInstruction,
        ),
      );
      const terminalPresentationSource =
        options?.initiationSource ??
        (options?.automationName !== undefined ||
        options?.watcherFired !== undefined
          ? 'automation'
          : undefined);
      const terminalInputId =
        options?.acceptedInputId ??
        (terminalPresentationSource === 'automation' ||
        terminalPresentationSource === 'hook'
          ? (options?.userMessageId ?? nextMsgId())
          : undefined);
      const terminalPromptText = terminalInputId
        ? terminalPresentationPrompt(
            unmarkedTerminalPromptText,
            terminalInputId,
          )
        : unmarkedTerminalPromptText;
      const watcherTerminalMessageIds = watcherDeliveryId
        ? {
            userMessageId: `watcher-${watcherDeliveryId}`,
            turnTimerMessageId: `watcher-${watcherDeliveryId}-timer`,
          }
        : options?.userMessageId
          ? {
              userMessageId: options.userMessageId,
              turnTimerMessageId: `${options.userMessageId}:turn-timer`,
            }
          : undefined;
      const watcherTerminalWriteKey = watcherDeliveryId
        ? `watcher-${watcherDeliveryId}`
        : undefined;
      const terminalWriteIdempotencyKey =
        options?.acceptedInputId ??
        watcherTerminalWriteKey ??
        (terminalPresentationSource === 'automation'
          ? options?.userMessageId
          : undefined);
      const terminalWriteOptions =
        options?.acceptedInputId !== undefined
          ? { acceptedInputId: options.acceptedInputId }
          : terminalWriteIdempotencyKey
            ? { idempotencyKey: terminalWriteIdempotencyKey }
            : undefined;
      const applyTerminalSendUiState = (): void => {
        tagStatusWrite(chatId, 'terminal-send');
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) return state;
          let changed = false;
          const tabs = currentWc.tabs.map((entry) => {
            if (entry.id !== chatId) {
              return entry;
            }
            const nextEntry = { ...entry };
            if (
              entry.provisionalFirstSend?.userMessageId ===
                options?.userMessageId &&
              entry.provisionalFirstSend?.phase === 'preparing'
            ) {
              nextEntry.provisionalFirstSend = {
                ...entry.provisionalFirstSend,
                phase: 'dispatched',
              };
              changed = true;
            }
            if (entry.status !== 'streaming') {
              nextEntry.status = 'streaming';
              changed = true;
            }
            if (entry.executionHarness === undefined) {
              nextEntry.executionHarness = executionHarnessForMessage;
              changed = true;
            }
            const titlePatch =
              entry.messages.length === 0
                ? firstMessageTitlePatch(entry, text)
                : null;
            if (titlePatch) {
              Object.assign(nextEntry, titlePatch);
              changed = true;
            }
            return nextEntry;
          });
          if (!changed) return state;
          const updated: WorktreeChatState = { ...currentWc, tabs };
          return {
            worktreeChats: { ...state.worktreeChats, [key]: updated },
          };
        });
      };
      const markAutoSurfacePending = (): void => {
        if (!isAutoInterfaceMode) return;
        useClaudeTerminalStore
          .getState()
          .markAutoSendPending(sel.projectId, sel.worktreeId, chatId);
      };
      const scheduleAutoBranchNaming = (): void => {
        if (!shouldScheduleAutoBranchNaming) return;
        scheduleTaskBranchNamingFromInitialInput(
          sel.projectId,
          sel.worktreeId,
          chatId,
          text,
          tab.selectedRepoId,
        );
      };
      const storedClaudeTerminalState = useClaudeTerminalStore
        .getState()
        .getStateForChat(sel.projectId, sel.worktreeId, chatId);
      const persistedClaudeTerminalState = tab.claudeTerminal
        ? {
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId,
            ...tab.claudeTerminal,
            launchStatus: 'ready' as const,
          }
        : undefined;
      const candidateClaudeTerminalState =
        storedClaudeTerminalState ?? persistedClaudeTerminalState;
      if (candidateClaudeTerminalState?.terminalId) {
        let terminalStateRead = false;
        let promptWritten = false;
        let endHandOver: ((ran: boolean) => void) | undefined;
        const stateAskedAt = Date.now();
        try {
          const terminalState = await window.api.claudeTerminal.getState(
            sel.projectId,
            sel.worktreeId,
            chatId,
          );
          terminalStateRead = true;
          const stateWaitMs = Date.now() - stateAskedAt;
          const terminalApprovalModeTransitions =
            waitForPendingApprovalModeTransitions(
              sel.projectId,
              sel.worktreeId,
              chatId,
            );
          if (terminalApprovalModeTransitions) {
            try {
              await terminalApprovalModeTransitions;
            } catch {
              options?.onPreDispatchRejected?.();
              return;
            }
          }
          if (keptOwnerLeft()) return;
          if (cannotSubmit()) {
            options?.onPreDispatchRejected?.();
            return;
          }
          if (
            canSendToClaudeTerminalState(terminalState) &&
            (options?.initiationSource === 'automation' ||
              options?.acceptedInputId !== undefined) &&
            terminalState.turnState === 'running'
          ) {
            if (options?.terminalPlanImplementation) {
              options.onPreDispatchRejected?.();
              return;
            }
            set((state) => {
              const currentWc = state.worktreeChats[key];
              if (!currentWc) return state;
              const updatedTabs = currentWc.tabs.map((t) =>
                t.id === chatId &&
                !hasQueuedAcceptedInput(t, options?.acceptedInputId)
                  ? handOffProvisionalFirstSendToQueue(
                      appendTerminalPromptToTab(
                        t,
                        {
                          text,
                          fileReferences,
                          attachmentPaths,
                          ...(attachmentPromptContexts
                            ? { attachmentPromptContexts }
                            : {}),
                          ...(options?.agentSent
                            ? { agentSent: options.agentSent }
                            : {}),
                          ...(inputMode ? { inputMode } : {}),
                          ...(acceptedQueuedDispatchOptions
                            ? { dispatchOptions: acceptedQueuedDispatchOptions }
                            : {}),
                        },
                        executionHarnessForMessage,
                        options?.composerAttachmentsReserved === true,
                      ),
                      options?.userMessageId,
                    )
                  : t,
              );
              return {
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: { ...currentWc, tabs: updatedTabs },
                },
              };
            });
            options?.onDispatchAccepted?.();
            options?.onQueuedWithoutDispatch?.('renderer');
            return;
          }
          if (stopsAtAccountChange()) return;
          if (canSendToClaudeTerminalState(terminalState)) {
            const clearedWith = terminalClearStep(
              options?.acceptedInputId,
              stateWaitMs,
            );
            const clearDispositions = await writeClaudeTerminalClearSequence(
              terminalState.terminalId,
              {
                ...terminalWriteOptions,
                step: clearedWith,
              },
            );
            const postClearApprovalModeTransitions =
              waitForPendingApprovalModeTransitions(
                sel.projectId,
                sel.worktreeId,
                chatId,
              );
            if (postClearApprovalModeTransitions) {
              try {
                await postClearApprovalModeTransitions;
              } catch {
                options?.onPreDispatchRejected?.();
                return;
              }
            }
            if (keptOwnerLeft()) return;
            if (stopsAtAccountChange()) return;
            if (cannotSubmit()) {
              options?.onPreDispatchRejected?.();
              return;
            }
            if (presentedSubmission) {
              set((state) =>
                updateChatTab(state, key, chatId, (entry) => {
                  if (
                    entry.provisionalFirstSend?.userMessageId !==
                    presentedSubmission.userMessageId
                  )
                    return entry;
                  const replaceEcho = (message: ChatMessage): ChatMessage =>
                    message.id === presentedSubmission.userMessageId
                      ? {
                          ...message,
                          blocks: [
                            ...(fileReferences?.length
                              ? [
                                  {
                                    type: 'file_references' as const,
                                    references: fileReferences,
                                  },
                                ]
                              : []),
                            { type: 'text', text },
                          ],
                          attachmentPaths,
                        }
                      : message;
                  return {
                    ...entry,
                    messages: entry.messages.map(replaceEcho),
                    pendingUserMessages:
                      entry.pendingUserMessages?.map(replaceEcho),
                    provisionalFirstSend: {
                      ...entry.provisionalFirstSend,
                      terminalPromptText,
                    },
                  };
                }),
              );
            }
            endHandOver = handOver(personalId);
            const promptDispositions = await writeClaudeTerminalPrompt(
              terminalState.terminalId,
              terminalPromptText,
              {
                hasAttachments: (attachmentPaths?.length ?? 0) > 0,
                ...terminalWriteOptions,
                maySubmit: () => !keptOwnerLeft(),
                clearedWith,
              },
            );
            promptWritten = true;
            endHandOver(true);
            const terminalPromptAlreadyWritten =
              terminalWriteIdempotencyKey &&
              [...clearDispositions, ...promptDispositions].every(
                (disposition) => disposition === 'already_written',
              );
            clearUsageLimitBannerForDispatchedUserMessage(
              sel.projectId,
              sel.worktreeId,
              chatId,
              set,
              { kind: 'turn_started', turnId: undefined },
            );
            const watcherFired = options?.watcherFired;
            if (watcherFired) {
              set((state) => {
                const wc2 = state.worktreeChats[key];
                if (!wc2) return state;
                const tabs = wc2.tabs.map((entry) =>
                  entry.id === chatId
                    ? {
                        ...entry,
                        pendingClaudeTerminalWatcherMessages:
                          watcherDeliveryId &&
                          entry.pendingClaudeTerminalWatcherMessages?.some(
                            (pending) =>
                              pending.deliveryId === watcherDeliveryId,
                          )
                            ? entry.pendingClaudeTerminalWatcherMessages
                            : [
                                ...(
                                  entry.pendingClaudeTerminalWatcherMessages ??
                                  []
                                ).slice(
                                  -(
                                    MAX_PENDING_CLAUDE_TERMINAL_WATCHER_MESSAGES -
                                    1
                                  ),
                                ),
                                {
                                  text,
                                  submittedText: terminalPromptText,
                                  ...(watcherDeliveryId
                                    ? { deliveryId: watcherDeliveryId }
                                    : {}),
                                  watcherFired,
                                },
                              ],
                      }
                    : entry,
                );
                const updated: WorktreeChatState = { ...wc2, tabs };
                return {
                  worktreeChats: {
                    ...state.worktreeChats,
                    [key]: updated,
                  },
                };
              });
            }
            set((state) => {
              const wc2 = state.worktreeChats[key];
              if (!wc2) return state;
              let cleared = false;
              const tabs = wc2.tabs.map((t) => {
                if (
                  t.id !== chatId ||
                  ((t.pendingAttachments?.length ?? 0) === 0 &&
                    t.pendingRevertAttachmentPath === undefined &&
                    (t.pendingSystemInstructions?.length ?? 0) === 0)
                ) {
                  return t;
                }
                cleared = true;
                const next = {
                  ...t,
                  pendingAttachments: options?.composerAttachmentsReserved
                    ? t.pendingAttachments
                    : undefined,
                  pendingRevertAttachmentPath:
                    options?.composerAttachmentsReserved
                      ? t.pendingRevertAttachmentPath
                      : undefined,
                };
                delete next.pendingSystemInstructions;
                return next;
              });
              if (!cleared) return state;
              const updated: WorktreeChatState = { ...wc2, tabs };
              return {
                worktreeChats: {
                  ...state.worktreeChats,
                  [key]: updated,
                },
              };
            });
            if (terminalPromptAlreadyWritten) {
              const queuedMessage = get().worktreeChats[key]?.tabs.find(
                (entry) => entry.id === chatId,
              )?.queuedMessages[0];
              if (
                watcherTerminalMessageIds &&
                queuedMessage?.text === text &&
                isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
              ) {
                const disposition = await get().dispatchChatCommand(
                  sel,
                  {
                    type: 'chat.commit_terminal_initial_prompt',
                    chatId,
                    ...watcherTerminalMessageIds,
                    text: queuedMessage.text,
                    ...(queuedMessage.inputMode
                      ? { inputMode: queuedMessage.inputMode }
                      : {}),
                    ...(queuedMessage.fileReferences
                      ? { fileReferences: queuedMessage.fileReferences }
                      : {}),
                    ...(queuedMessage.attachmentPaths
                      ? { attachmentPaths: queuedMessage.attachmentPaths }
                      : {}),
                    ...(queuedMessage.attachmentPromptContexts
                      ? {
                          attachmentPromptContexts:
                            queuedMessage.attachmentPromptContexts,
                        }
                      : {}),
                    ...(tab.pendingSystemInstructions?.length
                      ? {
                          pendingSystemInstructionIds:
                            tab.pendingSystemInstructions.map(
                              (instruction) => instruction.id,
                            ),
                        }
                      : {}),
                    ...(options?.watcherFired
                      ? { watcherFired: options.watcherFired }
                      : {}),
                  },
                  watcherDeliveryId
                    ? {
                        commandId: `watcher-${watcherDeliveryId}-terminal-prompt`,
                      }
                    : TERMINAL_SEND_FAILURE_OPTIONS,
                );
                if (disposition !== 'accepted') {
                  throw new Error(
                    'Failed to persist consumed terminal initial prompt',
                  );
                }
                const submittedAt = terminalSubmittedAt;
                set((state) => {
                  const wc2 = state.worktreeChats[key];
                  if (!wc2) return state;
                  let changed = false;
                  const tabs = wc2.tabs.map((entry) => {
                    if (entry.id !== chatId) return entry;
                    const pendingQueuedMessage = entry.queuedMessages[0];
                    if (
                      !pendingQueuedMessage ||
                      pendingQueuedMessage.text !== text
                    ) {
                      return entry;
                    }
                    changed = true;
                    const consumed = appendConsumedClaudeTerminalInitialPrompt(
                      entry,
                      pendingQueuedMessage,
                      submittedAt,
                      watcherTerminalMessageIds,
                    );
                    return {
                      ...consumed,
                      ...(entry.provisionalFirstSend
                        ? {
                            provisionalFirstSend: {
                              ...entry.provisionalFirstSend,
                              phase: 'dispatched' as const,
                            },
                          }
                        : {}),
                    };
                  });
                  if (!changed) return state;
                  const updated: WorktreeChatState = { ...wc2, tabs };
                  return {
                    worktreeChats: {
                      ...state.worktreeChats,
                      [key]: updated,
                    },
                  };
                });
              }
              notifyDispatchAccepted();
              return;
            }
            markAutoSurfacePending();
            applyTerminalSendUiState();
            scheduleAutoBranchNaming();
            notifyDispatchAccepted();
            return;
          }
        } catch (err) {
          if (!promptWritten) endHandOver?.(false);
          const current = get().worktreeChats[key]?.tabs.find(
            (entry) => entry.id === chatId,
          );
          const terminalFirstSend = current?.provisionalFirstSend;
          if (
            presentedSubmission &&
            terminalFirstSend?.userMessageId ===
              presentedSubmission.userMessageId &&
            terminalFirstSend.terminalUserMessageId &&
            current?.messages.some(
              (message) =>
                message.id === terminalFirstSend.terminalUserMessageId,
            )
          ) {
            notifyDispatchAccepted();
            return;
          }
          const acceptedInputId = options?.acceptedInputId;
          const refusal =
            acceptedInputId !== undefined &&
            !options?.terminalPlanImplementation
              ? terminalStateRead
                ? await terminalPromptRefusal(err)
                : 'unavailable'
              : 'refused';
          if (keptOwnerLeft()) return;
          if (acceptedInputId !== undefined && refusal !== 'refused') {
            set((state) =>
              updateChatTab(state, key, chatId, (entry) =>
                refusal === 'sent'
                  ? dropSentTerminalPrompt(entry, acceptedInputId)
                  : queueKeptTerminalPrompt(entry, acceptedInputId, refusal, {
                      text,
                      fileReferences,
                      attachmentPaths,
                      ...(attachmentPromptContexts
                        ? { attachmentPromptContexts }
                        : {}),
                      ...(options?.agentSent
                        ? { agentSent: options.agentSent }
                        : {}),
                      ...(inputMode ? { inputMode } : {}),
                      ...(acceptedQueuedDispatchOptions
                        ? { dispatchOptions: acceptedQueuedDispatchOptions }
                        : {}),
                    }),
              ),
            );
            options?.onDispatchAccepted?.();
            if (refusal !== 'sent') {
              options?.onQueuedWithoutDispatch?.('renderer');
              retryKeptTerminalPrompt({ ...sel, chatId }, acceptedInputId);
            }
            return;
          }
          const errorMessage = extractIpcErrorMessage(err);
          const failedAt = Date.now();
          const rejectedAcceptedAgentInput =
            acceptedInputId !== undefined &&
            errorMessage === ACCEPTED_AGENT_SENDER_UNREACHABLE_MESSAGE;
          set((state) => {
            const wc2 = state.worktreeChats[key];
            if (!wc2) return state;
            const tabs = wc2.tabs.map((t) =>
              t.id === chatId
                ? {
                    ...t,
                    status: 'error' as const,
                    error: errorMessage,
                    ...(rejectedAcceptedAgentInput
                      ? {
                          queuedMessages: t.queuedMessages.filter(
                            (message) =>
                              message.dispatchOptions?.acceptedInputId !==
                              acceptedInputId,
                          ),
                        }
                      : {}),
                    messages: [
                      ...t.messages,
                      {
                        id: nextMsgId(),
                        role: 'system' as const,
                        blocks: [{ type: 'text' as const, text: errorMessage }],
                        timestamp: failedAt,
                      },
                    ],
                  }
                : t,
            );
            const updated: WorktreeChatState = { ...wc2, tabs };
            return {
              worktreeChats: { ...state.worktreeChats, [key]: updated },
            };
          });
          options?.onDispatchRejected?.();
          if (options?.throwOnDispatchFailure === true) {
            throw err;
          }
          return;
        }
      }

      if (stopsAtAccountChange()) return;
      const hadOtherQueuedMessages = tab.queuedMessages.length > 0;
      if (options?.terminalPlanImplementation && hadOtherQueuedMessages) {
        options.onPreDispatchRejected?.();
        return;
      }
      const launchOptions = presentedSubmission
        ? acceptedQueuedDispatchOptions
        : queuedDispatchOptions;
      const launchId =
        hadOtherQueuedMessages || launchOptions?.localAccountEpoch === undefined
          ? undefined
          : (launchOptions.userMessageId ??
            options?.userMessageId ??
            newComposerMessageId());
      const launchMessage = {
        text,
        fileReferences,
        attachmentPaths,
        ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
        ...(options?.agentSent ? { agentSent: options.agentSent } : {}),
        ...(inputMode ? { inputMode } : {}),
        ...(launchOptions && {
          dispatchOptions: {
            ...launchOptions,
            ...(launchId && { userMessageId: launchId }),
          },
        }),
      };
      if (!options?.terminalPlanImplementation)
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) return state;
          const updatedTabs = currentWc.tabs.map((t) =>
            t.id === chatId &&
            !hasQueuedAcceptedInput(t, options?.acceptedInputId)
              ? handOffProvisionalFirstSendToQueue(
                  appendQueuedMessageToTab(
                    t,
                    launchMessage,
                    executionHarnessForMessage,
                    options?.composerAttachmentsReserved === true,
                  ),
                  options?.userMessageId,
                )
              : t,
          );
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...currentWc, tabs: updatedTabs },
            },
          };
        });
      if (
        options?.onTerminalQueueAccepted &&
        get()
          .worktreeChats[key]?.tabs.find((entry) => entry.id === chatId)
          ?.queuedMessages.includes(launchMessage)
      ) {
        options.onTerminalQueueAccepted();
      }
      markAutoSurfacePending();
      applyTerminalSendUiState();
      scheduleAutoBranchNaming();
      let launchAccepted = false;
      let promptTaken = false;
      const endLaunch = handOver(launchId);
      const launchedTab = (): ChatTab | undefined =>
        get().worktreeChats[key]?.tabs.find((entry) => entry.id === chatId);
      const clearTerminalSendUiState = (): void =>
        endClaudeTerminalSend({ ...sel, chatId }, tab.status);
      const settleEmptyLaunch = (): void => {
        const current = launchedTab();
        if (
          current?.queuedMessages.every(
            (message) => message.queuedHookQueueId !== undefined,
          ) &&
          (current.status === 'streaming' ||
            !ownsLocalSend(options?.localAccountEpoch))
        )
          clearTerminalSendUiState();
      };
      const terminalLaunch = get()
        .ensureClaudeTerminal(
          chatId,
          sel,
          undefined,
          hadOtherQueuedMessages ? undefined : terminalPromptText,
          terminalWriteIdempotencyKey
            ? {
                initialPromptIdempotencyKey: terminalWriteIdempotencyKey,
                mayLaunch: (): boolean =>
                  hadOtherQueuedMessages || !keptOwnerLeft(),
              }
            : undefined,
        )
        .then(async (launched) => {
          launchAccepted = true;
          promptTaken = launched?.lastLaunchConsumedInitialPrompt === true;
          if (!promptTaken) endLaunch(false);
          if (
            options?.terminalPlanImplementation &&
            launched?.lastLaunchConsumedInitialPrompt !== true
          ) {
            settleEmptyLaunch();
            options.onPreDispatchRejected?.();
            return;
          }
          const refreshedTab = launchedTab();
          if (
            !hadOtherQueuedMessages &&
            launched?.lastLaunchConsumedInitialPrompt === true
          ) {
            const queuedMessage = options?.terminalPlanImplementation
              ? launchMessage
              : refreshedTab?.queuedMessages[0];
            if (queuedMessage?.text === text) {
              const submittedAt = terminalSubmittedAt;
              const messageIds = watcherTerminalMessageIds ?? {
                userMessageId: nextMsgId(),
                turnTimerMessageId: nextMsgId(),
              };
              if (isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)) {
                const disposition = await get().dispatchChatCommand(
                  sel,
                  {
                    type: 'chat.commit_terminal_initial_prompt',
                    chatId,
                    ...messageIds,
                    text: queuedMessage.text,
                    ...(queuedMessage.inputMode
                      ? { inputMode: queuedMessage.inputMode }
                      : {}),
                    ...(queuedMessage.fileReferences
                      ? { fileReferences: queuedMessage.fileReferences }
                      : {}),
                    ...(queuedMessage.attachmentPaths
                      ? { attachmentPaths: queuedMessage.attachmentPaths }
                      : {}),
                    ...(queuedMessage.attachmentPromptContexts
                      ? {
                          attachmentPromptContexts:
                            queuedMessage.attachmentPromptContexts,
                        }
                      : {}),
                    ...(tab.pendingSystemInstructions?.length
                      ? {
                          pendingSystemInstructionIds:
                            tab.pendingSystemInstructions.map(
                              (instruction) => instruction.id,
                            ),
                        }
                      : {}),
                    ...(options?.watcherFired
                      ? { watcherFired: options.watcherFired }
                      : {}),
                  },
                  watcherDeliveryId
                    ? {
                        commandId: `watcher-${watcherDeliveryId}-terminal-prompt`,
                      }
                    : TERMINAL_SEND_FAILURE_OPTIONS,
                );
                if (
                  disposition !== 'accepted' &&
                  (watcherDeliveryId || options?.acceptedInputId !== undefined)
                ) {
                  throw new Error(
                    'Failed to persist consumed terminal initial prompt',
                  );
                }
              }
              if (!options?.terminalPlanImplementation)
                set((state) => {
                  const wc2 = state.worktreeChats[key];
                  if (!wc2) return state;
                  let changed = false;
                  const tabs = wc2.tabs.map((entry) => {
                    if (entry.id !== chatId) return entry;
                    const queuedMessage = entry.queuedMessages[0];
                    if (!queuedMessage || queuedMessage.text !== text) {
                      return entry;
                    }
                    changed = true;
                    const consumed = appendConsumedClaudeTerminalInitialPrompt(
                      entry,
                      queuedMessage,
                      submittedAt,
                      messageIds,
                    );
                    return {
                      ...consumed,
                      ...(entry.provisionalFirstSend
                        ? {
                            provisionalFirstSend: {
                              ...entry.provisionalFirstSend,
                              phase: 'dispatched' as const,
                            },
                          }
                        : {}),
                    };
                  });
                  if (!changed) return state;
                  const updated: WorktreeChatState = { ...wc2, tabs };
                  return {
                    worktreeChats: { ...state.worktreeChats, [key]: updated },
                  };
                });
            }
            endLaunch(true);
            const consumedInstructionIds = new Set(
              tab.pendingSystemInstructions?.map(
                (instruction) => instruction.id,
              ) ?? [],
            );
            set((state) => {
              const wc2 = state.worktreeChats[key];
              if (!wc2) return state;
              let changed = false;
              const tabs = wc2.tabs.map((entry) => {
                if (
                  entry.id !== chatId ||
                  (entry.pendingSystemInstructions?.length ?? 0) === 0
                ) {
                  return entry;
                }
                const pendingSystemInstructions =
                  entry.pendingSystemInstructions?.filter(
                    (instruction) =>
                      !consumedInstructionIds.has(instruction.id),
                  ) ?? [];
                if (
                  pendingSystemInstructions.length ===
                  (entry.pendingSystemInstructions?.length ?? 0)
                ) {
                  return entry;
                }
                changed = true;
                const next = { ...entry };
                if (pendingSystemInstructions.length > 0) {
                  next.pendingSystemInstructions = pendingSystemInstructions;
                } else {
                  delete next.pendingSystemInstructions;
                }
                return next;
              });
              if (!changed) return state;
              const updated: WorktreeChatState = { ...wc2, tabs };
              return {
                worktreeChats: { ...state.worktreeChats, [key]: updated },
              };
            });
            clearUsageLimitBannerForDispatchedUserMessage(
              sel.projectId,
              sel.worktreeId,
              chatId,
              set,
              { kind: 'turn_started', turnId: undefined },
            );
            notifyDispatchAccepted();
            return;
          }
          const runtimeAfterLaunch = useClaudeTerminalStore
            .getState()
            .getStateForChat(sel.projectId, sel.worktreeId, chatId);
          if (
            (refreshedTab?.queuedMessages.length ?? 0) > 0 &&
            refreshedTab?.queuedMessages[0]?.queuedHookQueueId === undefined &&
            canSendToClaudeTerminalState(runtimeAfterLaunch)
          ) {
            get().forceQueuedMessage(0, {
              projectId: sel.projectId,
              worktreeId: sel.worktreeId,
              chatId,
            });
          } else {
            settleEmptyLaunch();
          }
        });
      const awaitsLaunch = options?.awaitTerminalLaunch === true;
      const rejectTerminalLaunch = (error: unknown): void => {
        endLaunch(promptTaken);
        if (!launchAccepted && keptOwnerLeft()) {
          clearTerminalSendUiState();
          return;
        }
        if (options?.terminalPlanImplementation) {
          options.onDispatchRejected?.();
          return;
        }
        if (launchAccepted || !(watcherDeliveryId || awaitsLaunch)) {
          if (
            error instanceof ClaudeTerminalLaunchError &&
            (error.code === 'terminal_limit' || error.code === 'cannot_start')
          ) {
            const reason = error.message;
            set((state) =>
              updateChatTab(state, key, chatId, (entry) => ({
                ...entry,
                queuedMessages: entry.queuedMessages.map((message) =>
                  message === launchMessage ? { ...message, reason } : message,
                ),
              })),
            );
          }
          options?.onQueuedWithoutDispatch?.('renderer');
          return;
        }
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) return state;
          let changed = false;
          const tabs = currentWc.tabs.map((entry) => {
            if (entry.id !== chatId) return entry;
            const queuedMessages = entry.queuedMessages.filter(
              (message) => message !== launchMessage,
            );
            if (queuedMessages.length === entry.queuedMessages.length) {
              return entry;
            }
            changed = true;
            return { ...entry, queuedMessages };
          });
          if (!changed) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...currentWc, tabs },
            },
          };
        });
        options?.onDispatchRejected?.();
      };
      if (
        watcherDeliveryId ||
        awaitsLaunch ||
        options?.terminalPlanImplementation
      ) {
        try {
          await terminalLaunch;
        } catch (error: unknown) {
          rejectTerminalLaunch(error);
          if (options?.throwOnDispatchFailure === true) throw error;
        }
      } else {
        void terminalLaunch.catch((error: unknown) => {
          rejectTerminalLaunch(error);
        });
      }
      return;
    }

    const localSubmission = local && isPersonalSend(options, inputMode);
    const ownerDeparted = (id: string): void => {
      if (!sameAccount()) return;
      ownerChanged = true;
      if (localSubmission && accountEpoch !== undefined)
        holdLeavingSend({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
          owner: accountEpoch,
          userMessageId: id,
          text,
          fileReferences,
          attachmentPaths,
        });
      set((state) =>
        updateChatTab(state, key, chatId, (entry) => {
          if (!isSameChat(tab, entry)) return entry;
          const queued = entry.pendingQueueMessages?.find(
            (row) => row.userMessageId === id,
          )?.localSend;
          return retireRemovedPendingTurn(
            queued
              ? clearAcceptedQueuedComposerAttachments(
                  entry,
                  queued.pendingAttachments ?? [],
                  queued.revertAttachmentPath,
                )
              : entry,
            id,
          );
        }),
      );
      releaseSendingLease(key, chatId, id);
      options?.onOwnerChanged?.();
    };

    const keepLostText = (id: string): boolean =>
      accountEpoch === undefined ||
      keepLostReplyText(
        chatId,
        id,
        { owner: accountEpoch, account: dispatchedAccount },
        { text, fileReferences, attachmentPaths },
      );

    const retainLostReply = (id: string): boolean => {
      noteLostReply(id);
      set((state) =>
        updateChatTab(state, key, chatId, (entry) => {
          if (!isSameChat(tab, entry)) return entry;
          const held = retainUnconfirmedSend(entry, id);
          if (held === entry) return entry;
          return withdrawQueuedSends(held, entry.queuedMessages);
        }),
      );
      const current = get().worktreeChats[key]?.tabs.find(
        (entry) => entry.id === chatId,
      );
      if (!sameAccount()) return false;
      if (!current) keepLostText(id);
      if (!current || !isSameChat(tab, current)) return false;
      if (
        current.pendingUserMessages?.some(
          (row) => row.id === id && row.localSend?.unconfirmed,
        ) ||
        current.pendingQueueMessages?.some(
          (row) => row.userMessageId === id && row.localSend?.unconfirmed,
        )
      ) {
        if (!keepLostText(id)) set({ tabDraftSaveFailure: chatId });
        options?.onDispatchUncertain?.();
        return true;
      }
      releaseSendingLease(key, chatId, id);
      notifyDispatchAccepted();
      return false;
    };

    const hasPendingInputDelivery =
      tab?.inputDelivery?.rows.some((row) =>
        ['sending', 'pending', 'cancelling'].includes(row.state),
      ) === true;
    const cloudTurnStarting =
      isWebCoreScope(sel.projectId) &&
      useWebCoreStartingTurnStore.getState().byChat[
        liveReplyKey({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
        })
      ] === true;
    if (
      hasPendingInputDelivery ||
      ((tab.status === 'streaming' ||
        hasPendingSendingLease(tab, Date.now()) ||
        cloudTurnStarting) &&
        (!tab.pendingPlanExit || tab.queuedMessages.length > 0))
    ) {
      const userMessageId = options?.userMessageId ?? newComposerMessageId();
      const clearPendingQueuePresentation = (): void => {
        set((state) => {
          const scope = state.worktreeChats[key];
          if (!scope) return state;
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: {
                ...scope,
                tabs: scope.tabs.map((entry) =>
                  entry.id !== chatId
                    ? entry
                    : {
                        ...(entry.pendingQueueMessages?.some(
                          (pending) => pending.userMessageId === userMessageId,
                        )
                          ? cancelProvisionalFirstSendQueue(
                              entry,
                              userMessageId,
                            )
                          : entry),
                        pendingQueueMessages:
                          entry.pendingQueueMessages?.filter(
                            (pending) =>
                              pending.userMessageId !== userMessageId,
                          ),
                      },
                ),
              },
            },
          };
        });
      };
      const presentsQueue =
        !isCoworkChatTarget(sel.projectId) &&
        options?.assistantMode === undefined;
      const submission: NonNullable<ChatTab['pendingQueueMessages']>[number] = {
        userMessageId,
        ...(localSubmission
          ? {
              localSend: {
                pendingAttachments,
                revertAttachmentPath,
                ...(options?.textKeptByCaller && {
                  textKeptByCaller: true as const,
                }),
              },
            }
          : {}),
        ...(!presentsQueue ? { hidden: true as const } : {}),
        previousHostIds: tab.queuedMessages.flatMap((row) =>
          row.hostQueueEntryId ? [row.hostQueueEntryId] : [],
        ),
        message: {
          text,
          fileReferences,
          attachmentPaths,
          attachmentPromptContexts,
          inputMode,
          pendingSend: true,
        },
      };
      const presentQueue = (entry: ChatTab): ChatTab => {
        let next = handOffProvisionalFirstSendToQueue(entry, userMessageId);
        const echo = options?.eagerEcho;
        if (echo) {
          const pending = next.pendingUserMessages?.filter(
            (row) => row !== echo,
          );
          next = {
            ...next,
            messages: next.messages.filter((row) => row !== echo),
            pendingUserMessages: pending?.length ? pending : undefined,
            pendingTurn:
              next.pendingUserMessages?.includes(echo) &&
              next.pendingTurn?.userMessageId === userMessageId
                ? undefined
                : next.pendingTurn,
          };
        }
        return {
          ...next,
          pendingQueueMessages: [
            ...(next.pendingQueueMessages ?? []),
            submission,
          ],
        };
      };
      if (presentsQueue || localSubmission)
        set((state) => updateChatTab(state, key, chatId, presentQueue));
      const approvalCacheKey = approvalDefaultCacheKey(
        sel.projectId,
        sel.worktreeId,
      );
      let approvalModeForSend =
        tab.approvalMode ?? get().approvalDefaultsCache[approvalCacheKey];
      if (!approvalModeForSend) {
        const resolvedMode = await get().fetchApprovalDefault(
          sel.projectId,
          sel.worktreeId,
        );
        const latestTab = get().worktreeChats[key]?.tabs.find(
          (candidate) => candidate.id === chatId,
        );
        approvalModeForSend = latestTab?.approvalMode ?? resolvedMode;
      }
      try {
        const streamingApprovalModeTransitions =
          waitForPendingApprovalModeTransitions(
            sel.projectId,
            sel.worktreeId,
            chatId,
          );
        if (streamingApprovalModeTransitions) {
          await streamingApprovalModeTransitions;
        }
      } catch {
        if (!sameAccount()) return;
        clearPendingQueuePresentation();
        options?.onPreDispatchRejected?.();
        return;
      }
      if (!sameAccount() || rejectIfObsolete(clearPendingQueuePresentation))
        return;
      const latestTabForSend =
        get().worktreeChats[key]?.tabs.find(
          (candidate) => candidate.id === chatId,
        ) ?? tab;
      approvalModeForSend =
        latestTabForSend.approvalMode ?? approvalModeForSend;
      const pendingSystemInstructionsForSend =
        latestTabForSend.pendingSystemInstructions ?? [];
      const pendingSystemInstructionIdsForSend =
        pendingSystemInstructionsForSend.map((instruction) => instruction.id);
      const restoreReservedSystemInstructions = (): void => {
        if (pendingSystemInstructionsForSend.length === 0) return;
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) return state;
          let changed = false;
          const tabs = currentWc.tabs.map((entry) => {
            if (entry.id !== chatId) return entry;
            const existingIds = new Set(
              entry.pendingSystemInstructions?.map(
                (instruction) => instruction.id,
              ) ?? [],
            );
            const missing = pendingSystemInstructionsForSend.filter(
              (instruction) => !existingIds.has(instruction.id),
            );
            if (missing.length === 0) return entry;
            changed = true;
            return {
              ...entry,
              pendingSystemInstructions: [
                ...missing,
                ...(entry.pendingSystemInstructions ?? []),
              ],
            };
          });
          if (!changed) return state;
          const updated: WorktreeChatState = { ...currentWc, tabs };
          return {
            worktreeChats: { ...state.worktreeChats, [key]: updated },
          };
        });
      };
      if (pendingSystemInstructionIdsForSend.length > 0) {
        set((state) => {
          const currentWc = state.worktreeChats[key];
          if (!currentWc) return state;
          let changed = false;
          const tabs = currentWc.tabs.map((entry) => {
            if (entry.id !== chatId) return entry;
            const nextEntry = consumePendingSystemInstructionsFromTab(
              entry,
              pendingSystemInstructionIdsForSend,
            );
            changed ||= nextEntry !== entry;
            return nextEntry;
          });
          if (!changed) return state;
          const updated: WorktreeChatState = { ...currentWc, tabs };
          return {
            worktreeChats: { ...state.worktreeChats, [key]: updated },
          };
        });
      }
      const streamingProviderType = resolveTabProviderType(latestTabForSend);
      let authDependencyRefusalError: Error | undefined;
      if (options?.webCorePrincipalId !== undefined)
        bindWebCoreSend(userMessageId, options.webCorePrincipalId);
      if (options?.webCoreAccountEpoch !== undefined)
        bindWebCoreSendAccount(userMessageId, options.webCoreAccountEpoch);
      if (options?.webCoreSendPress !== undefined)
        attachCloudSendPress(userMessageId, options.webCoreSendPress);
      if (options?.webCoreCommandId !== undefined)
        attachCloudSendCommand(userMessageId, options.webCoreCommandId);
      if (pairedFenceMoved()) {
        clearPendingQueuePresentation();
        return;
      }
      const steerIntent = steerIntentForLiveTurn(
        options?.steerIntent,
        get().runtimeByChatId[chatId]?.activeTurn?.userMessageId,
      );
      const steerIntentForSend = steerIntent
        ? {
            sendWhileRunning: steerIntent.sendWhileRunning,
            steerTurnId: steerIntent.steerTurnId,
          }
        : {};
      const freshChoice = takeFreshSessionChoice(set, key, chatId);
      if (!sameAccount()) return;
      const sending = sendToBackend({
        ...(options?.assistantMode
          ? { assistantMode: options.assistantMode }
          : {}),
        ...(options?.appAdvisorContext
          ? { appAdvisorContext: options.appAdvisorContext }
          : {}),
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        userMessageId,
        text,
        ...(fileReferences?.length ? { fileReferences } : {}),
        ...(attachmentPaths?.length ? { attachmentPaths } : {}),
        ...(attachmentPromptContexts?.length
          ? { attachmentPromptContexts }
          : {}),
        ...(inputMode ? { inputMode } : {}),
        planMode: latestTabForSend.planMode,
        approvalMode: approvalModeForSend,
        ...(latestTabForSend.sessionApprovalRules?.length
          ? { sessionApprovalRules: latestTabForSend.sessionApprovalRules }
          : {}),
        modelConfig: latestTabForSend.modelConfig,
        thinkingLevel: latestTabForSend.thinkingLevel,
        model: latestTabForSend.model,
        sdkSessionId: latestTabForSend.sdkSessionId,
        ...(startsFreshSession({
          sessionId: latestTabForSend.sdkSessionId,
          choice: freshChoice,
        })
          ? { startFreshSession: true as const }
          : {}),
        globalInstructionsSnapshot: latestTabForSend.globalInstructionsSnapshot,
        ...(pendingSystemInstructionsForSend.length
          ? {
              pendingSystemInstructions: pendingSystemInstructionsForSend,
            }
          : {}),
        pluginSelections: latestTabForSend.pluginSelections,
        deferredToolsAllowed: latestTabForSend.deferredToolsAllowed !== false,
        providerType: streamingProviderType,
        executionHarness: executionHarnessForMessage,
        interfaceMode: latestTabForSend.interfaceMode,
        codexProposalMode: latestTabForSend.proposalMode,
        ...(latestTabForSend.selectedRepoId
          ? { selectedRepoId: latestTabForSend.selectedRepoId }
          : {}),
        ...(options?.hiddenContext &&
        options.hiddenContext.kind !== 'agent-sender-context'
          ? { hiddenContext: options.hiddenContext }
          : {}),
        ...(options?.activePlan ? { activePlan: options.activePlan } : {}),
        ...(options?.contextProjectId
          ? { contextProjectId: options.contextProjectId }
          : {}),
        ...(options?.initiationSource
          ? { initiationSource: options.initiationSource }
          : {}),
        ...(options?.routedBotModeOrigins
          ? { routedBotModeOrigins: options.routedBotModeOrigins }
          : {}),
        ...(options?.automationName
          ? { automationName: options.automationName }
          : {}),
        ...(options?.packageOverlay
          ? { packageOverlay: options.packageOverlay }
          : {}),
        ...(latestTabForSend.aiCreditsRouting?.active
          ? { aiCreditsRouting: latestTabForSend.aiCreditsRouting }
          : {}),
        ...(latestTabForSend.subscriptionBillingOverride
          ? { subscriptionBillingOverride: true }
          : {}),
        ...(statesBilling && options?.pressedBilling
          ? { billing: options.pressedBilling }
          : {}),
        ...(latestTabForSend.modelSelectionMode === 'auto'
          ? { modelSelectionMode: 'auto' as const }
          : {}),
        ...steerIntentForSend,
      });
      let answered = false;
      const stopWatchingQueue = options?.onOwnerChanged
        ? watchLocalSendOwner(options.localAccountEpoch, sameAccount)
        : undefined;
      const hostQueueDispatch = spendFreshSessionChoice(
        set,
        { key, chatId },
        freshChoice,
        sending,
      )
        .then((sendResult) => {
          answered = true;
          if (!sameAccount()) return;
          if (sendResult?.ownerChanged) return ownerDeparted(userMessageId);
          if (sendResult?.watcherDeliveryHeld) {
            clearPendingQueuePresentation();
            restoreReservedSystemInstructions();
            options?.onDispatchRejected?.();
            if (options?.throwOnDispatchFailure === true)
              authDependencyRefusalError = new Error(
                'Watcher delivery is held.',
              );
            return;
          }
          const refusedAuthDependencies = sendResult?.refusedAuthDependencies;
          if (refusedAuthDependencies) {
            const returned = options?.onPreDispatchRejected?.(
              refusedAuthDependencies,
            );
            if (returned !== false) clearPendingQueuePresentation();
            restoreReservedSystemInstructions();
            applyAuthDependencyRefusal(
              set,
              key,
              chatId,
              refusedAuthDependencies,
              {
                failTab: false,
                owner: localSubmission ? accountEpoch : undefined,
                ...(returned === true ? { returnedId: userMessageId } : {}),
              },
            );
            options?.onDispatchRejected?.(refusedAuthDependencies);
            if (options?.throwOnDispatchFailure === true)
              authDependencyRefusalError = new Error(
                refusedAuthDependencies.message,
              );
            return;
          }
          const refusedSend = sendResult?.refusedSend;
          if (refusedSend) {
            const restored =
              !refusedSend.saved &&
              options?.onPreDispatchRejected?.(refusedSend) === true;
            if (restored || refusedSend.saved) clearPendingQueuePresentation();
            restoreReservedSystemInstructions();
            options?.onDispatchRejected?.(refusedSend);
            set((state) =>
              updateChatTab(state, key, chatId, (entry) => ({
                ...entry,
                sendRefusal: sendRefusalText(refusedSend),
              })),
            );
            if (options?.throwOnDispatchFailure === true)
              authDependencyRefusalError = new Error(refusedSend.message);
            return;
          }
          if (sendResult?.modelRoutingNotice) {
            useGitHubStore
              .getState()
              .addToast(sendResult.modelRoutingNotice, 'info');
          }
          if (!presentsQueue && localSubmission)
            clearPendingQueuePresentation();
          set((state) => {
            const currentWc = state.worktreeChats[key];
            if (!currentWc) return state;
            let changed = false;
            const tabs = currentWc.tabs.map((entry) => {
              if (entry.id !== chatId) return entry;
              const nextEntry = clearAcceptedQueuedComposerAttachments(
                entry,
                pendingAttachments,
                revertAttachmentPath,
              );
              if (nextEntry.executionHarness === undefined) {
                changed = true;
                return {
                  ...nextEntry,
                  executionHarness: executionHarnessForMessage,
                };
              }
              changed ||= nextEntry !== entry;
              return nextEntry;
            });
            if (!changed) return state;
            const updated: WorktreeChatState = { ...currentWc, tabs };
            return {
              worktreeChats: { ...state.worktreeChats, [key]: updated },
            };
          });
          clearUsageLimitBannerForDispatchedUserMessage(
            sel.projectId,
            sel.worktreeId,
            chatId,
            set,
            { kind: 'turn_started', turnId: userMessageId },
          );
          notifyDispatchAccepted();
          options?.onQueuedWithoutDispatch?.('host');
        })
        .catch((error: unknown) => {
          if (!sameAccount()) {
            if (localSubmission && localDispatchStarted && !answered)
              keepLostText(userMessageId);
            return;
          }
          if (pairedFenceMoved()) {
            clearPendingQueuePresentation();
            return;
          }
          if (error instanceof PairedAccountCheckTimeoutError) {
            clearPendingQueuePresentation();
            restoreReservedSystemInstructions();
            set((state) =>
              updateChatTab(state, key, chatId, (entry) => ({
                ...entry,
                sendRefusal: error.message,
              })),
            );
            return;
          }
          const uncertain =
            localSubmission && localDispatchStarted && !answered;
          if (uncertain) {
            if (!retainLostReply(userMessageId)) {
              if (sameAccount()) options?.onQueuedWithoutDispatch?.('host');
              return;
            }
          } else {
            const current = get().worktreeChats[key]?.tabs.find(
              (entry) => entry.id === chatId,
            );
            if (
              !isCoworkChatTarget(sel.projectId) &&
              options?.assistantMode === undefined &&
              adoptableProvisionalFirstSend(current, userMessageId)?.phase ===
                'queued' &&
              !current?.pendingQueueMessages?.some(
                (pending) => pending.userMessageId === userMessageId,
              )
            ) {
              notifyDispatchAccepted();
              options?.onQueuedWithoutDispatch?.('host');
              return;
            }
            clearPendingQueuePresentation();
            restoreReservedSystemInstructions();
            options?.onDispatchRejected?.();
          }
          if (
            !options?.suppressDispatchErrorToast &&
            (uncertain ||
              !raiseActionFailureOnScreen(
                [
                  chatFailurePlace({
                    projectId: sel.projectId,
                    worktreeId: sel.worktreeId,
                    chatId,
                  }),
                ],
                {
                  source: 'chat-send',
                  message: "Couldn't send your message.",
                  caught: error,
                },
              ))
          ) {
            const { meta, onClick } = getChatToastAttribution({
              projectId: sel.projectId,
              worktreeId: sel.worktreeId,
              chatId,
            });
            useGitHubStore
              .getState()
              .addToast(
                uncertain
                  ? LOCAL_DELIVERY_UNKNOWN
                  : "Couldn't send your message.",
                'error',
                onClick,
                {
                  ...meta,
                  ...(uncertain
                    ? {
                        forceInApp: true,
                        suppressOsNotification: true,
                        localSendNotice: userMessageId,
                      }
                    : {}),
                  caught: error,
                },
              );
            if (uncertain) followLocalSendNotice(key, chatId, userMessageId);
          }
          if (options?.throwOnDispatchFailure === true) {
            throw error;
          }
        })
        .finally(stopWatchingQueue);
      if (options?.throwOnDispatchFailure || options?.awaitHostQueueDispatch) {
        await hostQueueDispatch;
        if (authDependencyRefusalError) throw authDependencyRefusalError;
      }
      return;
    }

    const adoptedFirstSend = adoptableProvisionalFirstSend(
      get().worktreeChats[key]?.tabs.find((entry) => entry.id === chatId),
      options?.userMessageId,
    );
    const now =
      options?.submittedAt ??
      (adoptedFirstSend?.phase === 'preparing'
        ? adoptedFirstSend.submittedAt
        : Date.now());
    const initialClaudeTerminalSnapshot = useClaudeTerminalStore
      .getState()
      .getStateForChat(sel.projectId, sel.worktreeId, chatId);
    const providerTypeForSend = resolveTabProviderType(tab);
    if (providerTypeForSend === 'ollama') {
      useOllamaConnectionBannerStore
        .getState()
        .recordSendTarget(ollamaBannerTarget);
    }
    const shouldStartFreshAppAdvisorNativeSession =
      shouldStartFreshNativeAppAdvisorSessionAfterTerminal(
        sel,
        tab,
        initialClaudeTerminalSnapshot,
      );
    const sdkSessionIdForSend = shouldStartFreshAppAdvisorNativeSession
      ? undefined
      : resolveNativeSendSdkSessionId(tab, initialClaudeTerminalSnapshot);
    const shouldClearFreshClaudeTerminalHandoff =
      shouldStartFreshAppAdvisorNativeSession ||
      (providerTypeForSend === 'claude' &&
        !chatTabHasConversationContent(tab) &&
        (tab.claudeTerminal !== undefined ||
          initialClaudeTerminalSnapshot?.sdkSessionId !== undefined));
    const shouldClearNonClaudeTerminalState =
      providerTypeForSend !== 'claude' && tab?.claudeTerminal !== undefined;
    const lastTurnWasResumeAttempt = Boolean(sdkSessionIdForSend);
    const nextCodexProposalMode =
      tab?.planMode &&
      tab.trackedPlanSource === 'codex' &&
      tab.hasOutstandingProposal
        ? 'required'
        : tab?.proposalMode;
    const startsNewTrackedChat = shouldEmitNewChatStartedWatcher(tab);
    const newChatStartedWatcherFiredAt = new Date(now).toISOString();

    const userMsg: ChatMessage = {
      id: options?.userMessageId ?? newComposerMessageId(),
      role: 'user',
      blocks: [
        ...(fileReferences && fileReferences.length > 0
          ? [{ type: 'file_references', references: fileReferences } as const]
          : []),
        { type: 'text', text },
      ],
      timestamp: now,
      ...(attachmentPaths ? { attachmentPaths } : {}),
      ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
      ...(inputMode ? { inputMode } : {}),
    };
    const artifactCarry = qualifyingArtifactCarry(tab, {
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId,
    });

    const automationInfoMsg: ChatMessage | null =
      options?.initiationSource === 'automation'
        ? {
            id: `${userMsg.id}-automation-info`,
            role: 'system',
            blocks: [
              {
                type: 'automation_info',
                timestamp: now,
                ...(options.automationName
                  ? { activityName: options.automationName }
                  : {}),
              },
            ],
            timestamp: now,
          }
        : null;

    const timerMsg: ChatMessage = {
      id: nextMsgId(),
      role: 'system',
      blocks: [
        {
          type: 'turn_timer',
          startedAt: adoptedFirstSend?.retryStartedAt ?? now,
          completedAt: null,
        },
      ],
      timestamp: now,
    };

    const sendingLease = isScopeRevisionedLive(
      get(),
      sel.projectId,
      sel.worktreeId,
    )
      ? createSendingLease(userMsg.id, 'send', now)
      : undefined;
    if (!sendingLease) tagStatusWrite(chatId, 'send');
    let generatedTitle:
      | (Pick<ChatTab, 'title' | 'automaticTitleState'> & {
          readonly before: Partial<ChatTab>;
        })
      | undefined;
    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;

      const updatedTabs = currentWc.tabs.map((tab) => {
        if (tab.id !== chatId) return tab;

        const isFirstMessage = tab.messages.every(
          (message) => message.id === userMsg.id,
        );
        const titlePatch = isFirstMessage
          ? firstMessageTitlePatch(tab, text)
          : null;
        if (titlePatch)
          generatedTitle = {
            ...titlePatch,
            before: {
              title: tab.title,
              automaticTitleState: tab.automaticTitleState,
            },
          };

        const nextTab: ChatTab = {
          ...tab,
          ...titlePatch,
          ...(sendingLease ? { sendingLease } : { status: 'streaming' }),
          proposalMode: nextCodexProposalMode ?? tab.proposalMode,
          ...(retiresSupersededPlanExit(tab)
            ? {
                pendingPlanExit: undefined,
                pendingPlanExitRequestId: undefined,
              }
            : {}),
          pendingAttachments: options?.composerAttachmentsReserved
            ? tab.pendingAttachments
            : undefined,
          pendingRevertAttachmentPath: options?.composerAttachmentsReserved
            ? tab.pendingRevertAttachmentPath
            : undefined,
          messages: [
            ...tab.messages.filter(
              (message) => watcherUserMessageId || message.id !== userMsg.id,
            ),
            ...(automationInfoMsg ? [automationInfoMsg] : []),
            ...(watcherUserMessageId &&
            tab.messages.some((message) => message.id === watcherUserMessageId)
              ? []
              : [userMsg]),
            timerMsg,
          ],
          ...(sendingLease || localSubmission
            ? {
                pendingTurn: {
                  userMessageId: userMsg.id,
                  timerMessage: timerMsg,
                },
                pendingUserMessages: [
                  ...(tab.pendingUserMessages ?? []).filter(
                    (message) => message.id !== userMsg.id,
                  ),
                  localSubmission
                    ? {
                        ...userMsg,
                        localSend: {
                          timerId: timerMsg.id,
                          personal: true as const,
                          ...(options?.textKeptByCaller && {
                            textKeptByCaller: true as const,
                          }),
                          optimisticStreaming: !sendingLease,
                          ...(titlePatch
                            ? {
                                ownedTitle: titlePatch,
                                priorTitle: {
                                  title: tab.title,
                                  automaticTitleState: tab.automaticTitleState,
                                },
                              }
                            : {}),
                        },
                      }
                    : userMsg,
                ],
              }
            : adoptedFirstSend
              ? {
                  pendingTurn:
                    tab.pendingTurn?.userMessageId === userMsg.id
                      ? undefined
                      : tab.pendingTurn,
                  pendingUserMessages: tab.pendingUserMessages?.some(
                    (message) => message.id !== userMsg.id,
                  )
                    ? tab.pendingUserMessages.filter(
                        (message) => message.id !== userMsg.id,
                      )
                    : undefined,
                }
              : {}),
          ...(tab.provisionalFirstSend?.userMessageId === userMsg.id
            ? {
                provisionalFirstSend: {
                  ...tab.provisionalFirstSend,
                  phase: 'dispatched' as const,
                },
              }
            : {}),
          lastTurnWasResumeAttempt,
          executionHarness: executionHarnessForMessage,
          sendRefusal: undefined,
          cancelRequestedByUser: undefined,
          cloudStop: undefined,
          stoppedTurnResume: undefined,
          lastEventAt: now,
        };
        if (startsNewTrackedChat) {
          delete nextTab.newChatStartedWatcherPending;
          nextTab.newChatStartedWatcherFiredAt = newChatStartedWatcherFiredAt;
        }
        if (shouldClearNonClaudeTerminalState) {
          delete nextTab.claudeTerminal;
        }
        if (shouldClearFreshClaudeTerminalHandoff) {
          delete nextTab.sdkSessionId;
          delete nextTab.claudeForkSessionOnNextSend;
          delete nextTab.claudeTerminal;
        }
        return nextTab;
      });

      const updated = { ...currentWc, tabs: updatedTabs };
      return {
        pendingPlanExits: retiresSupersededPlanExit(tab)
          ? clearPendingPlanExitForChat(
              state.pendingPlanExits,
              sel.projectId,
              sel.worktreeId,
              chatId,
            )
          : state.pendingPlanExits,
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    if (sendingLease) scheduleSendingLeaseExpiry(key, chatId, sendingLease);
    if (artifactCarry.length > 0) {
      get().recordAgentArtifactCarry(
        { projectId: sel.projectId, worktreeId: sel.worktreeId, chatId },
        userMsg.id,
        artifactCarry,
      );
    }

    const reconcileRejectedPlanExit = async (lost = false): Promise<void> => {
      if (!sameAccount() || !retiresSupersededPlanExit(tab)) return;
      if (isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)) {
        if (lost) return;
        get().refreshChatScopeRevisioned(sel.projectId, sel.worktreeId);
        await waitForChatScopeLive(sel.projectId, sel.worktreeId);
        return;
      }
      const file = await chatBackendFor(sel)
        .chat.loadTabs(sel)
        .catch(() => undefined);
      if (!ownsLocalSend(options?.localAccountEpoch)) return;
      const canonical = file?.tabs.find((entry) => entry.id === chatId);
      if (
        !canonical?.pendingPlanExit ||
        (lost && canonical.latestRevisionNumber !== tab.latestRevisionNumber) ||
        canonical.pendingPlanExitRequestId !== tab.pendingPlanExitRequestId ||
        canonical.trackedPlanId !== tab.trackedPlanId
      )
        return;
      set((state) => {
        const current = state.worktreeChats[key];
        const entry = current?.tabs.find(
          (candidate) => candidate.id === chatId,
        );
        if (
          !current ||
          !entry ||
          (lost &&
            (entry.createdAt !== tab.createdAt ||
              entry.latestRevisionNumber !== tab.latestRevisionNumber ||
              state.chatStateSync[key] !== undefined ||
              !entry.pendingUserMessages?.some(
                (row) => row.id === userMsg.id && row.localSend?.unconfirmed,
              ))) ||
          entry.messages
            .slice()
            .reverse()
            .find((message) => message.role === 'user')?.id !== userMsg.id ||
          entry.pendingPlanExit ||
          entry.pendingPlanExitRequestId ||
          entry.trackedPlanId !== tab.trackedPlanId ||
          entry.trackedPlanReviewStatus !== tab.trackedPlanReviewStatus
        )
          return state;
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...current,
              tabs: current.tabs.map((candidate) =>
                candidate.id === chatId
                  ? {
                      ...candidate,
                      pendingPlanExit: canonical.pendingPlanExit,
                      pendingPlanExitRequestId:
                        canonical.pendingPlanExitRequestId,
                    }
                  : candidate,
              ),
            },
          },
        };
      });
    };
    const clearPendingUserPresentation = (
      cancelledBeforeDispatch = false,
      refused = false,
    ): void => {
      set((state) => {
        const scope = state.worktreeChats[key];
        if (!scope) return state;
        if (refused && localSubmission) {
          const entry = scope.tabs.find((candidate) => candidate.id === chatId);
          const pending = entry?.pendingUserMessages?.find(
            (row) => row.id === userMsg.id,
          )?.localSend;
          const echo = entry?.messages.find((row) => row.id === userMsg.id);
          if (pending && echo)
            rememberRefusal(
              echo,
              accountEpoch,
              entry?.provisionalFirstSend?.userMessageId === userMsg.id
                ? entry.provisionalFirstSend
                : pending,
            );
        }
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: {
              ...scope,
              tabs: scope.tabs.map((entry) =>
                entry.id !== chatId
                  ? entry
                  : {
                      ...withoutSendingLease(
                        cancelledBeforeDispatch
                          ? rejectUndispatchedProvisionalFirstSend(
                              entry,
                              userMsg.id,
                              timerMsg.id,
                            )
                          : entry,
                        userMsg.id,
                      ),
                      ...(cancelledBeforeDispatch &&
                      generatedTitle &&
                      !entry.customTitle &&
                      entry.title === generatedTitle.title &&
                      entry.automaticTitleState ===
                        generatedTitle.automaticTitleState
                        ? generatedTitle.before
                        : {}),
                      pendingTurn:
                        entry.pendingTurn?.userMessageId === userMsg.id
                          ? undefined
                          : entry.pendingTurn,
                      pendingUserMessages: entry.pendingUserMessages?.filter(
                        (message) => message.id !== userMsg.id,
                      ),
                    },
              ),
            },
          },
        };
      });
    };
    let refusedAuthDependencies: ChatSendAuthRefusal | undefined;
    let refusedSend: ChatSendRefusal | undefined;
    let watcherDeliveryHeld = false;
    let sendRefused = false;
    const preparationKey = nativeSendKey({ ...sel, chatId });
    const preparations =
      pendingNativeSends.get(preparationKey) ??
      new Set<NativeSendPreparation>();
    const preparation: NativeSendPreparation = {
      cancelled: false,
      dispatched: false,
    };
    preparations.add(preparation);
    pendingNativeSends.set(preparationKey, preparations);
    let routingStartedAt: number | undefined;
    let cancelledSendNotified = false;
    let hostDispatchStarted = false;
    let immediateAnswered = false;
    const clearRoutingMarker = (): void => {
      if (routingStartedAt === undefined) return;
      set((state) => {
        const current = state.worktreeChats[key];
        if (!current) return state;
        const tabs = current.tabs.map((entry) => {
          if (
            entry.id !== chatId ||
            entry.modelRoutingStartedAt !== routingStartedAt
          )
            return entry;
          const next = { ...entry };
          delete next.modelRoutingStartedAt;
          return next;
        });
        return {
          worktreeChats: {
            ...state.worktreeChats,
            [key]: { ...current, tabs },
          },
        };
      });
    };
    const rollBackUnsentSend = (refusal?: string): void => {
      set((state) =>
        updateChatTab(state, key, chatId, (entry) => ({
          ...entry,
          ...(sendingLease ? {} : { status: tab.status, error: tab.error }),
          messages: entry.messages.filter(
            (message) =>
              message.id !== userMsg.id && message.id !== timerMsg.id,
          ),
          ...(refusal === undefined ? {} : { sendRefusal: refusal }),
        })),
      );
      clearPendingUserPresentation(true);
      set((state) =>
        updateChatTab(state, key, chatId, (entry) =>
          entry.pendingTurn === undefined &&
          entry.sendingLease === undefined &&
          entry.status !== 'streaming'
            ? { ...entry, cancelRequestedByUser: undefined }
            : entry,
        ),
      );
    };
    const rejectCancelledSend = async (
      withdrawUnsent = false,
      hostFailure?: { error: unknown },
    ): Promise<void> => {
      if (!sameAccount() || pairedFenceMoved()) return;
      clearRoutingMarker();
      if (pairedFence !== undefined || withdrawUnsent) rollBackUnsentSend();
      clearPendingUserPresentation(!hostDispatchStarted);
      await reconcileRejectedPlanExit();
      if (!sameAccount()) return;
      if (
        !cancelledSendNotified &&
        !refusedAuthDependencies &&
        !watcherDeliveryHeld &&
        !sendRefused
      ) {
        cancelledSendNotified = true;
        if (!hostDispatchStarted) options?.onPreDispatchRejected?.();
        options?.onDispatchRejected?.(refusedSend);
      }
      if (options?.throwOnDispatchFailure === true) {
        if (hostFailure) throw hostFailure.error;
        throw new Error('Message stopped before it was sent.');
      }
    };
    try {
      if (
        isCoworkChatTarget(sel.projectId) &&
        !chatTabHasConversationContent(tab)
      ) {
        await get().flushWorktreeTabs(sel.projectId, sel.worktreeId);
      }

      const postFlushApprovalModeTransitions =
        waitForPendingApprovalModeTransitions(
          sel.projectId,
          sel.worktreeId,
          chatId,
        );
      if (postFlushApprovalModeTransitions) {
        await postFlushApprovalModeTransitions;
      }

      let currentTab = get().worktreeChats[key]?.tabs.find(
        (t) => t.id === chatId,
      );
      const approvalCacheKey = approvalDefaultCacheKey(
        sel.projectId,
        sel.worktreeId,
      );
      let approvalModeForSend =
        currentTab?.approvalMode ??
        get().approvalDefaultsCache[approvalCacheKey];
      if (!approvalModeForSend) {
        const resolvedMode = await get().fetchApprovalDefault(
          sel.projectId,
          sel.worktreeId,
        );
        const latestTab = get().worktreeChats[key]?.tabs.find(
          (candidate) => candidate.id === chatId,
        );
        approvalModeForSend = latestTab?.approvalMode ?? resolvedMode;
      }

      if (!sameAccount()) return;
      const claudeTerminalSnapshot = useClaudeTerminalStore
        .getState()
        .getStateForChat(sel.projectId, sel.worktreeId, chatId);
      const knownClaudeTerminalId =
        claudeTerminalSnapshot?.terminalId ?? tab?.claudeTerminal?.terminalId;
      if (
        parksInRenderer &&
        providerTypeForSend === 'claude' &&
        knownClaudeTerminalId
      ) {
        const latestClaudeTerminalState =
          await window.api.claudeTerminal.getState(
            sel.projectId,
            sel.worktreeId,
            chatId,
          );
        if (latestClaudeTerminalState?.turnState === 'running') {
          throw new Error(
            `${brandText.appName} is available when the Claude Code turn is idle.`,
          );
        }
        await useClaudeTerminalStore
          .getState()
          .cleanup(
            sel.projectId,
            sel.worktreeId,
            chatId,
            'switch-to-native-send',
          );
      }

      if (isWebCoreScope(sel.projectId)) {
        const created = await taskCreationSettled(sel).then(
          () => true,
          () => false,
        );
        if (!created) {
          await rejectCancelledSend();
          return;
        }
        await selectionSaveSettled(chatId);
      }

      const preDispatchApprovalModeTransitions =
        waitForPendingApprovalModeTransitions(
          sel.projectId,
          sel.worktreeId,
          chatId,
        );
      if (preDispatchApprovalModeTransitions) {
        await preDispatchApprovalModeTransitions;
      }
      currentTab = get().worktreeChats[key]?.tabs.find(
        (candidate) => candidate.id === chatId,
      );
      if (!sameAccount()) return;
      const obsolete = cannotSubmit();
      if (preparation.cancelled || obsolete) {
        await rejectCancelledSend(obsolete);
        return;
      }
      approvalModeForSend =
        currentTab?.approvalMode ??
        get().approvalDefaultsCache[approvalCacheKey] ??
        approvalModeForSend;
      const resumePointRequired =
        currentTab?.forkedFrom?.resumePointRequired === true &&
        currentTab.claudeForkSessionOnNextSend === true &&
        sdkSessionIdForSend !== undefined;
      const claudeForkResumeAt =
        currentTab?.claudeForkSessionOnNextSend &&
        sdkSessionIdForSend &&
        resumePointRequired
          ? resolveClaudeForkResume(
              currentTab.messages,
              currentTab.forkedFrom?.atMessageId,
            )?.resumeAt
          : undefined;
      const claudeForkStartsFresh =
        Boolean(sdkSessionIdForSend) &&
        currentTab?.claudeForkSessionOnNextSend === true &&
        resumePointRequired &&
        !claudeForkResumeAt;
      const safeSdkSessionIdForSend = claudeForkStartsFresh
        ? undefined
        : sdkSessionIdForSend;

      const autoRoutingStartedAt =
        currentTab?.modelSelectionMode === 'auto' ? Date.now() : undefined;
      const setAutoRoutingStartedAt = (value: number | undefined): void => {
        set((state) => {
          const current = state.worktreeChats[key];
          if (!current) return state;
          const tabs = current.tabs.map((entry) => {
            if (entry.id !== chatId) return entry;
            if (value === undefined) {
              if (entry.modelRoutingStartedAt === undefined) return entry;
              const next = { ...entry };
              delete next.modelRoutingStartedAt;
              return next;
            }
            return { ...entry, modelRoutingStartedAt: value };
          });
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...current, tabs },
            },
          };
        });
      };
      if (autoRoutingStartedAt !== undefined) {
        routingStartedAt = autoRoutingStartedAt;
        setAutoRoutingStartedAt(autoRoutingStartedAt);
      }

      if (pairedFenceMoved()) {
        rollBackUnsentSend();
        return;
      }
      hostDispatchStarted = true;
      preparation.dispatched = true;
      if (options?.webCorePrincipalId !== undefined)
        bindWebCoreSend(userMsg.id, options.webCorePrincipalId);
      if (options?.webCoreAccountEpoch !== undefined)
        bindWebCoreSendAccount(userMsg.id, options.webCoreAccountEpoch);
      if (options?.webCoreSendPress !== undefined)
        attachCloudSendPress(userMsg.id, options.webCoreSendPress);
      if (options?.webCoreCommandId !== undefined)
        attachCloudSendCommand(userMsg.id, options.webCoreCommandId);
      const freshChoice = takeFreshSessionChoice(set, key, chatId);
      const startsFresh = startsFreshSession({
        sessionId: safeSdkSessionIdForSend,
        choice: freshChoice,
        noSafeForkPoint: claudeForkStartsFresh,
        leavesEmptyTerminal: shouldClearFreshClaudeTerminalHandoff,
      });
      if (!sameAccount()) return;
      const sending = sendToBackend({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        userMessageId: userMsg.id,
        text,
        ...(fileReferences && fileReferences.length > 0
          ? { fileReferences }
          : {}),
        ...(attachmentPaths ? { attachmentPaths } : {}),
        ...(attachmentPromptContexts ? { attachmentPromptContexts } : {}),
        ...(inputMode ? { inputMode } : {}),
        planMode:
          options?.planMode ??
          (isCoworkChatTarget(sel.projectId) ? false : currentTab?.planMode),
        approvalMode: approvalModeForSend,
        ...(currentTab?.sessionApprovalRules?.length
          ? { sessionApprovalRules: currentTab.sessionApprovalRules }
          : {}),
        modelConfig: currentTab?.modelConfig,
        thinkingLevel: currentTab?.thinkingLevel,
        model: currentTab?.model,
        sdkSessionId: safeSdkSessionIdForSend,
        globalInstructionsSnapshot: safeSdkSessionIdForSend
          ? currentTab?.globalInstructionsSnapshot
          : undefined,
        ...(currentTab?.codexReconstructionSeedId
          ? {
              codexReconstructionSeedId: currentTab.codexReconstructionSeedId,
            }
          : {}),
        ...(currentTab?.claudeForkSessionOnNextSend && safeSdkSessionIdForSend
          ? {
              claudeForkSession: true,
              ...(claudeForkResumeAt ? { claudeForkResumeAt } : {}),
            }
          : {}),
        ...(claudeForkStartsFresh ? { claudeForkStartsFresh: true } : {}),
        ...(startsFresh ? { startFreshSession: true as const } : {}),
        pluginSelections: currentTab?.pluginSelections,
        deferredToolsAllowed: currentTab?.deferredToolsAllowed !== false,
        providerType: currentTab?.providerType,
        executionHarness: currentTab?.executionHarness,
        codexProposalMode: currentTab?.proposalMode,
        ...(currentTab?.selectedRepoId
          ? { selectedRepoId: currentTab.selectedRepoId }
          : {}),
        ...(options?.assistantMode
          ? { assistantMode: options.assistantMode }
          : {}),
        ...(options?.hiddenContext &&
        options.hiddenContext.kind !== 'agent-sender-context'
          ? { hiddenContext: options.hiddenContext }
          : {}),
        ...(options?.activePlan ? { activePlan: options.activePlan } : {}),
        ...(options?.contextProjectId
          ? { contextProjectId: options.contextProjectId }
          : {}),
        ...(currentTab?.pendingSystemInstructions?.length
          ? { pendingSystemInstructions: currentTab.pendingSystemInstructions }
          : {}),
        ...(options?.appAdvisorContext
          ? { appAdvisorContext: options.appAdvisorContext }
          : {}),
        ...(options?.initiationSource
          ? { initiationSource: options.initiationSource }
          : {}),
        ...(options?.routedBotModeOrigins
          ? { routedBotModeOrigins: options.routedBotModeOrigins }
          : {}),
        ...(options?.automationName
          ? { automationName: options.automationName }
          : {}),
        ...(options?.packageOverlay
          ? { packageOverlay: options.packageOverlay }
          : {}),
        ...(startsNewTrackedChat ? { startsNewTrackedChat: true } : {}),
        ...(currentTab?.aiCreditsRouting?.active
          ? { aiCreditsRouting: currentTab.aiCreditsRouting }
          : {}),
        ...(currentTab?.subscriptionBillingOverride
          ? { subscriptionBillingOverride: true }
          : {}),
        ...(statesBilling && options?.pressedBilling
          ? { billing: options.pressedBilling }
          : {}),
        ...(currentTab?.modelSelectionMode === 'auto'
          ? { modelSelectionMode: 'auto' as const }
          : {}),
      });
      const sendResult = await spendFreshSessionChoice(
        set,
        { key, chatId },
        freshChoice,
        sending,
      );
      immediateAnswered = true;
      if (!sameAccount()) return;
      clearRoutingMarker();
      if (sendResult?.ownerChanged) return ownerDeparted(userMsg.id);
      if (sendResult?.watcherDeliveryHeld) {
        watcherDeliveryHeld = true;
        clearPendingUserPresentation();
        await reconcileRejectedPlanExit();
        if (!sameAccount()) return;
        options?.onDispatchRejected?.();
        if (options?.throwOnDispatchFailure === true) {
          throw new Error('Watcher delivery is held.');
        }
        return;
      }
      refusedAuthDependencies = sendResult?.refusedAuthDependencies;
      if (refusedAuthDependencies) {
        const returned =
          options?.onPreDispatchRejected?.(refusedAuthDependencies) === true;
        clearPendingUserPresentation(returned, !returned);
        await reconcileRejectedPlanExit();
        if (!sameAccount()) return;
        applyAuthDependencyRefusal(set, key, chatId, refusedAuthDependencies, {
          failTab: true,
          owner: localSubmission ? accountEpoch : undefined,
          timerId: timerMsg.id,
          startsNewTrackedChat,
          ...(returned ? { returnedId: userMsg.id } : {}),
        });
        options?.onDispatchRejected?.(refusedAuthDependencies);
        if (options?.throwOnDispatchFailure === true) {
          throw new Error(refusedAuthDependencies.message);
        }
        return;
      }
      refusedSend = sendResult?.refusedSend;
      if (refusedSend) {
        const message = sendRefusalText(refusedSend);
        const ollamaUnavailable = refusedSend.code === 'ollama_unavailable';
        if (ollamaUnavailable)
          useOllamaConnectionBannerStore
            .getState()
            .showUnavailable(ollamaBannerTarget);
        const restored =
          !refusedSend.saved &&
          options?.onPreDispatchRejected?.(refusedSend) === true;
        if (!restored) throw new Error(message);
        sendRefused = true;
        options?.onDispatchRejected?.(refusedSend);
        await reconcileRejectedPlanExit();
        if (!sameAccount()) return;
        clearPendingUserPresentation(true);
        set((state) =>
          updateChatTab(state, key, chatId, (entry) => ({
            ...entry,
            ...(sendingLease ? {} : { status: tab.status, error: tab.error }),
            messages: entry.messages.filter(
              (message) =>
                message.id !== userMsg.id && message.id !== timerMsg.id,
            ),
            sendRefusal: ollamaUnavailable ? undefined : message,
          })),
        );
        if (options?.throwOnDispatchFailure === true) throw new Error(message);
        return;
      }
      if (sendResult?.modelRoutingNotice) {
        useGitHubStore
          .getState()
          .addToast(sendResult.modelRoutingNotice, 'info');
      }
      if (sendResult?.disposition === 'already_accepted') {
        clearPendingUserPresentation();
        await reconcileRejectedPlanExit();
        if (!sameAccount()) return;
        set((state) => {
          const wc2 = state.worktreeChats[key];
          if (!wc2) return state;
          const tabs = wc2.tabs.map((entry) => {
            if (entry.id !== chatId) return entry;
            const messages = entry.messages.filter(
              (message) => message.id !== timerMsg.id,
            );
            if (messages.length === entry.messages.length) return entry;
            return {
              ...entry,
              ...(sendingLease ? {} : { status: tab.status, error: tab.error }),
              messages,
            };
          });
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...wc2, tabs },
            },
          };
        });
        notifyDispatchAccepted();
        return;
      }
      if (localSubmission && !sendingLease) clearPendingUserPresentation();
      if (sendingLease)
        releaseSendingLease(key, chatId, sendingLease.userMessageId);
      clearUsageLimitBannerForDispatchedUserMessage(
        sel.projectId,
        sel.worktreeId,
        chatId,
        set,
        { kind: 'turn_started', turnId: userMsg.id },
      );
      if (currentTab?.pendingSystemInstructions?.length) {
        set((state) => {
          const wc2 = state.worktreeChats[key];
          if (!wc2) return state;
          let changed = false;
          const tabs = wc2.tabs.map((entry) => {
            if (
              entry.id !== chatId ||
              (entry.pendingSystemInstructions?.length ?? 0) === 0
            ) {
              return entry;
            }
            changed = true;
            return clearPendingSystemInstructionsFromTab(entry);
          });
          if (!changed) return state;
          const updated: WorktreeChatState = { ...wc2, tabs };
          return {
            worktreeChats: { ...state.worktreeChats, [key]: updated },
          };
        });
      }
      notifyDispatchAccepted();
    } catch (err) {
      if (!sameAccount()) {
        if (localSubmission && localDispatchStarted && !immediateAnswered)
          keepLostText(userMsg.id);
        return;
      }
      if (pairedFenceMoved()) {
        rollBackUnsentSend();
        return;
      }
      if (err instanceof PairedAccountCheckTimeoutError) {
        hostDispatchStarted = false;
        rollBackUnsentSend(err.message);
        await reconcileRejectedPlanExit();
        return;
      }
      if (err instanceof PairedSendStoppedError) {
        hostDispatchStarted = false;
        await rejectCancelledSend();
        return;
      }
      if (
        pairedFence !== undefined &&
        !cancelledSendNotified &&
        isCapabilityUnavailable(err) &&
        pairedSessionOverForProject(sel.projectId) &&
        options?.onPreDispatchRejected?.() === true
      ) {
        cancelledSendNotified = true;
        options.onDispatchRejected?.();
        hostDispatchStarted = false;
        await rejectCancelledSend();
        return;
      }
      if (cancelledSendNotified && !hostDispatchStarted) throw err;
      clearRoutingMarker();
      const notStarted = turnNotStarted(err);
      if (
        localSubmission &&
        localDispatchStarted &&
        !immediateAnswered &&
        !notStarted
      ) {
        const retained = retainLostReply(userMsg.id);
        if (retained && retiresSupersededPlanExit(tab))
          void reconcileRejectedPlanExit(true);
        if (retained && options?.throwOnDispatchFailure === true) throw err;
        return;
      }
      if (
        preparation.cancelled &&
        !refusedSend &&
        (!adoptedFirstSend || !hostDispatchStarted)
      ) {
        await rejectCancelledSend(
          false,
          hostDispatchStarted ? { error: err } : undefined,
        );
        return;
      }
      if (
        adoptedFirstSend &&
        !notStarted &&
        !refusedAuthDependencies &&
        !watcherDeliveryHeld &&
        !sendRefused &&
        !refusedSend?.saved
      ) {
        const current = get().worktreeChats[key]?.tabs.find(
          (entry) => entry.id === chatId,
        );
        const currentUser = current?.messages
          .slice()
          .reverse()
          .find((message) => message.role === 'user');
        const acknowledged =
          current?.messages.some((message) => message.id === userMsg.id) &&
          ((isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId) &&
            !current.pendingUserMessages?.some(
              (message) => message.id === userMsg.id,
            )) ||
            current.messages
              .slice(
                current.messages.findIndex(
                  (message) => message.id === userMsg.id,
                ) + 1,
              )
              .some(
                (message) =>
                  message.role === 'assistant' ||
                  (message.id !== timerMsg.id &&
                    message.blocks.some(
                      (block) => block.type === 'turn_timer',
                    )),
              ));
        if (acknowledged || (currentUser && currentUser.id !== userMsg.id)) {
          notifyDispatchAccepted();
          return;
        }
      }
      if (
        isWebCoreScope(sel.projectId) &&
        isWebCoreSendRefusal(err) &&
        !cancelledSendNotified &&
        !sendRefused
      ) {
        cancelledSendNotified = true;
        const accountChanged = isAccountChangedRefusal(err);
        const restored =
          !accountChanged && options?.onPreDispatchRejected?.() === true;
        options?.onDispatchRejected?.();
        if (restored || accountChanged) {
          clearPendingUserPresentation(true);
          await reconcileRejectedPlanExit();
          if (!sameAccount()) return;
          const reason = extractIpcErrorMessage(err).trim();
          set((state) =>
            updateChatTab(state, key, chatId, (entry) => ({
              ...entry,
              ...(sendingLease ? {} : { status: tab.status, error: tab.error }),
              messages: entry.messages.filter(
                (message) =>
                  message.id !== userMsg.id && message.id !== timerMsg.id,
              ),
              sendRefusal: reason,
            })),
          );
          if (options?.throwOnDispatchFailure === true) throw err;
          return;
        }
      }
      if (
        isWebCoreScope(sel.projectId) &&
        err instanceof WebCoreSendUnknownError
      ) {
        clearPendingUserPresentation();
        if (get().worktreeChats[key] === undefined) {
          if (options?.throwOnDispatchFailure === true) throw err;
          return;
        }
        const { meta, onClick } = getChatToastAttribution({
          projectId: sel.projectId,
          worktreeId: sel.worktreeId,
          chatId,
        });
        useGitHubStore
          .getState()
          .addToast(WEB_CORE_SEND_UNKNOWN_NOTICE, 'info', onClick, {
            ...meta,
            forceInApp: true,
          });
        if (!cancelledSendNotified) options?.onDispatchRejected?.();
        if (options?.throwOnDispatchFailure === true) throw err;
        return;
      }
      clearPendingUserPresentation(false, true);
      await reconcileRejectedPlanExit();
      if (!sameAccount()) return;
      if (refusedAuthDependencies || watcherDeliveryHeld || sendRefused) {
        throw err;
      }
      if (
        providerTypeForSend === 'ollama' &&
        isOllamaUnavailableIpcError(err)
      ) {
        useOllamaConnectionBannerStore
          .getState()
          .showUnavailable(ollamaBannerTarget);
      }
      const errorMessage = notStarted
        ? TURN_NOT_STARTED
        : extractIpcErrorMessage(err);
      const failedAt = Date.now();
      const refusedAfterSave = refusedSend?.saved === true;
      tagStatusWrite(chatId, 'send');
      let forgetsPrimaryResume = false;
      set((state) => {
        const wc2 = state.worktreeChats[key];
        if (!wc2) return state;
        const tabs = wc2.tabs.map((t) => {
          if (t.id !== chatId) return t;
          const errorId = unsentPromptErrorId(userMsg.id);
          const timerId = unacceptedTurnTimerId(userMsg.id);
          const timerSaved = t.messages.some(({ id }) => id === timerId);
          const turnMessages = t.messages.flatMap((message) => {
            if (message.id === errorId) return [];
            if (message.id !== timerMsg.id) return [message];
            return timerSaved ? [] : [{ ...message, id: timerId }];
          });
          const completedMessages = closeOpenToolUseBlocks(
            completeTurnTimer(turnMessages, failedAt),
            {
              liveness: selectChildToolLiveness(
                useLiveBackgroundTaskStore.getState(),
                sel.projectId,
                sel.worktreeId,
                chatId,
              ),
              codexRootThreadId: t.sdkSessionId,
            },
          );
          const visibleErrorMessage: ChatMessage = {
            id: errorId,
            role: 'system',
            blocks: [{ type: 'text', text: errorMessage }],
            timestamp: failedAt,
          };
          if (localSubmission) {
            rememberRefusal(visibleErrorMessage, accountEpoch);
            const timer = completedMessages.find((row) => row.id === timerId);
            if (timer && !timerSaved) rememberRefusal(timer, accountEpoch);
          }
          const staleSessionInfo =
            executionHarnessForMessage === 'codex' &&
            t.lastTurnWasResumeAttempt === true &&
            isCodexMissingRolloutResumeError(errorMessage)
              ? getRecoverableLastUserMessage(completedMessages)
              : null;
          if (staleSessionInfo) {
            forgetsPrimaryResume = t.role === 'primary';
            const failedTab = {
              ...t,
              status: 'error' as const,
              error: errorMessage,
              messages: [...completedMessages, visibleErrorMessage],
              ...staleSessionTabPatch(t, staleSessionInfo),
            };
            if (startsNewTrackedChat) {
              delete failedTab.newChatStartedWatcherFiredAt;
              failedTab.newChatStartedWatcherPending = true;
            }
            return failedTab;
          }
          const failedTab = {
            ...t,
            status: 'error' as const,
            error: errorMessage,
            messages: refusedAfterSave
              ? completedMessages
              : [...completedMessages, visibleErrorMessage],
            ...(refusedAfterSave && { sendRefusal: errorMessage }),
            lastTurnWasResumeAttempt: undefined,
          };
          if (startsNewTrackedChat) {
            delete failedTab.newChatStartedWatcherFiredAt;
            failedTab.newChatStartedWatcherPending = true;
          }
          return failedTab;
        });
        const updated: WorktreeChatState = { ...wc2, tabs };
        return {
          worktreeChats: { ...state.worktreeChats, [key]: updated },
        };
      });
      if (
        forgetsPrimaryResume &&
        isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)
      )
        void get().dispatchChatCommand(
          sel,
          {
            type: 'chat.patch_tab_settings',
            tabId: chatId,
            patch: { sdkSessionId: null },
          },
          { quietIfUnavailable: true },
        );
      if (!cancelledSendNotified) options?.onDispatchRejected?.(refusedSend);
      if (options?.throwOnDispatchFailure === true) {
        throw err;
      }
    } finally {
      preparations.delete(preparation);
      if (
        preparations.size === 0 &&
        pendingNativeSends.get(preparationKey) === preparations
      ) {
        pendingNativeSends.delete(preparationKey);
      }
    }
  },

  presentProvisionalFirstSend: (target, input): boolean => {
    const key = worktreeKey(target);
    const tab = get().worktreeChats[key]?.tabs.find(
      (entry) => entry.id === target.chatId,
    );
    if (!tab || isLostReply(input.userMessageId)) return false;
    const presented = presentProvisionalFirstSendOnTab(tab, input);
    if (!presented) return false;
    if (presented !== tab) {
      set((state) =>
        updateChatTab(state, key, target.chatId, (entry) =>
          entry === tab
            ? presented
            : (presentProvisionalFirstSendOnTab(entry, input) ?? entry),
        ),
      );
    }
    return (
      get().worktreeChats[key]?.tabs.find((entry) => entry.id === target.chatId)
        ?.provisionalFirstSend?.userMessageId === input.userMessageId
    );
  },

  showSendRefusal: (target, reason): void => {
    set((state) =>
      updateChatTab(state, worktreeKey(target), target.chatId, (entry) => ({
        ...entry,
        sendRefusal: reason,
      })),
    );
  },

  dismissSendRefusal: (target): void => {
    set((state) =>
      updateChatTab(state, worktreeKey(target), target.chatId, (entry) => {
        if (entry.sendRefusal === undefined) return entry;
        const next = { ...entry };
        delete next.sendRefusal;
        return next;
      }),
    );
  },

  withdrawProvisionalFirstSend: (target, userMessageId): void => {
    set((state) =>
      updateChatTab(state, worktreeKey(target), target.chatId, (tab) =>
        withdrawProvisionalFirstSendFromTab(tab, userMessageId),
      ),
    );
  },

  failProvisionalFirstSend: (target, input): boolean => {
    set((state) =>
      updateChatTab(state, worktreeKey(target), target.chatId, (tab) =>
        failProvisionalFirstSendOnTab(
          tab,
          input.userMessageId,
          input.attemptId,
          input.failure,
          input.refusedBeforeDispatch === true,
        ),
      ),
    );
    const record = get().worktreeChats[worktreeKey(target)]?.tabs.find(
      (entry) => entry.id === target.chatId,
    )?.provisionalFirstSend;
    return (
      record?.userMessageId === input.userMessageId &&
      record.failure?.failureId === input.failure.failureId
    );
  },

  retryProvisionalFirstSend: (target, input): boolean => {
    set((state) =>
      updateChatTab(state, worktreeKey(target), target.chatId, (tab) =>
        retryFailedProvisionalFirstSendOnTab(
          tab,
          input.userMessageId,
          input.failureId,
          input.attemptId,
        ),
      ),
    );
    const record = get().worktreeChats[worktreeKey(target)]?.tabs.find(
      (entry) => entry.id === target.chatId,
    )?.provisionalFirstSend;
    return (
      record?.userMessageId === input.userMessageId &&
      record.phase === 'preparing' &&
      record.attemptId === input.attemptId
    );
  },

  handOffProvisionalFirstSend: (target, userMessageId): void => {
    set((state) =>
      updateChatTab(state, worktreeKey(target), target.chatId, (tab) =>
        handOffProvisionalFirstSendToQueue(tab, userMessageId),
      ),
    );
  },

  setChatInterfaceMode: async (
    tabId,
    mode,
    target,
  ): Promise<ChatCommandDisposition | undefined> => {
    const effectiveMode = getEffectiveClaudeChatInterfaceMode(mode);
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : get().selectedWorktree;
    if (!sel) return;
    const key = worktreeKey(sel);
    const previousTab = get().worktreeChats[key]?.tabs.find(
      (tab) => tab.id === tabId,
    );
    const previousMode = previousTab?.interfaceMode;
    const persistedMode = getPersistedClaudeChatInterfaceMode(effectiveMode);
    let changed = false;
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      const updatedTabs = wc.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        if (
          getEffectiveClaudeChatInterfaceMode(tab.interfaceMode) ===
          effectiveMode
        ) {
          return tab;
        }
        changed = true;
        const nextTab: ChatTab = { ...tab };
        if (persistedMode) {
          nextTab.interfaceMode = persistedMode;
        } else {
          delete nextTab.interfaceMode;
        }
        return nextTab;
      });
      if (!changed) return state;
      const updated: WorktreeChatState = { ...wc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    if (changed) {
      useClaudeTerminalStore
        .getState()
        .clearAutoSendPending(sel.projectId, sel.worktreeId, tabId);
      const rollbackMode = (): void => {
        set((state) => {
          const wc = state.worktreeChats[key];
          if (!wc) return state;
          const tabs = wc.tabs.map((tab) => {
            if (tab.id !== tabId) return tab;
            const next = { ...tab };
            if (previousMode) next.interfaceMode = previousMode;
            else delete next.interfaceMode;
            return next;
          });
          return {
            worktreeChats: {
              ...state.worktreeChats,
              [key]: { ...wc, tabs },
            },
          };
        });
      };
      if (previousTab?.queuedHookPlaceholder === true) {
        const finish = beginQueuedHookEdit(
          get,
          `${key}/${tabId}`,
          'interfaceMode',
        );
        let updated: boolean;
        try {
          ({ updated } = await chatBackendFor(
            sel,
          ).chat.setQueuedHookChatInterfaceMode({
            projectId: sel.projectId,
            worktreeId: sel.worktreeId,
            chatId: tabId,
            interfaceMode: effectiveMode,
          }));
        } catch {
          rollbackMode();
          return 'transport_failed';
        } finally {
          finish();
        }
        if (updated) return 'accepted';
        const currentTab = get().worktreeChats[key]?.tabs.find(
          (tab) => tab.id === tabId,
        );
        if (currentTab?.queuedHookPlaceholder === true) {
          rollbackMode();
          return 'rejected';
        }
      }
      if (isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)) {
        const disposition = await get().dispatchChatCommand(
          sel,
          {
            type: 'chat.patch_tab_settings',
            tabId,
            patch: { interfaceMode: persistedMode ?? null },
          },
          {
            rollback: rollbackMode,
            failureNotice: { title: CHAT_VIEW_FAILED_TITLE, scope: 'chat' },
          },
        );
        return disposition;
      }
    }
    return undefined;
  },

  ensureClaudeTerminal: async (
    tabId,
    target,
    dimensions,
    initialPrompt,
    options,
  ): Promise<ClaudeTerminalClientState | undefined> => {
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : get().selectedWorktree;
    if (!sel) return undefined;
    const key = worktreeKey(sel);
    const wc = get().worktreeChats[key];
    const tab = wc?.tabs.find((entry) => entry.id === tabId);
    if (!tab) return undefined;
    await get()
      .flushWorktreeTabs(sel.projectId, sel.worktreeId)
      .catch(() => undefined);
    const derivedAssistantMode =
      options?.assistantMode ??
      (isBotProjectId(sel.projectId) ? ('app-advisor' as const) : undefined);
    const launchRequest = {
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId: tabId,
      ...(derivedAssistantMode ? { assistantMode: derivedAssistantMode } : {}),
      cols: dimensions?.cols ?? 80,
      rows: dimensions?.rows ?? 24,
      ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
      ...(initialPrompt?.trim() ? { initialPrompt } : {}),
      ...(options?.initialPromptIdempotencyKey
        ? { initialPromptIdempotencyKey: options.initialPromptIdempotencyKey }
        : {}),
      ...(tab.interfaceMode ? { interfaceMode: tab.interfaceMode } : {}),
      tabSnapshot: toPersistedTab(tab),
    };
    const launched = await useClaudeTerminalStore
      .getState()
      .ensureLaunch(launchRequest, options?.mayLaunch);
    if (!launched.sdkSessionId) return launched;

    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;
      let changed = false;
      const tabs = currentWc.tabs.map((entry) => {
        if (
          entry.id !== tabId ||
          entry.sdkSessionId === launched.sdkSessionId
        ) {
          return entry;
        }
        changed = true;
        return { ...entry, sdkSessionId: launched.sdkSessionId };
      });
      if (!changed) return state;
      const updated: WorktreeChatState = { ...currentWc, tabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
    return launched;
  },

  cleanupClaudeTerminalForNativeSend: async (tabId, target): Promise<void> => {
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : get().selectedWorktree;
    if (
      !sel ||
      isPairedComputerId(sel.projectId) ||
      isWebCoreScope(sel.projectId)
    )
      return;
    const claudeTerminalState = useClaudeTerminalStore
      .getState()
      .getStateForChat(sel.projectId, sel.worktreeId, tabId);
    if (claudeTerminalState?.terminalId) {
      await useClaudeTerminalStore
        .getState()
        .cleanup(sel.projectId, sel.worktreeId, tabId, 'switch-to-native-send');
    }

    const key = worktreeKey(sel);
    set((state) => {
      const wc = state.worktreeChats[key];
      if (!wc) return state;
      let changed = false;
      const updatedTabs = wc.tabs.map((tab) => {
        if (tab.id !== tabId || tab.claudeTerminal === undefined) return tab;
        changed = true;
        const nextTab: ChatTab = { ...tab };
        delete nextTab.claudeTerminal;
        return nextTab;
      });
      if (!changed) return state;
      const updated: WorktreeChatState = { ...wc, tabs: updatedTabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
  },

  cancelSession: async (target, localStopId): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, chatId } = context;
    if (get().chatStateNotices[context.key]?.title === STOP_FAILED_TITLE)
      get().dismissChatStateNotice(sel.projectId, sel.worktreeId, chatId);
    const stopFence = mintFenceTokenFor(sel.projectId);
    const cloud = isWebCoreScope(sel.projectId);
    if (cloud && presentedCloudStop(context.activeTab) === 'stopping') return;
    const previousStop = context.activeTab?.cloudStop;
    const pressedPromptId =
      context.activeTab === undefined
        ? undefined
        : cloudStopPromptId(context.activeTab);
    const stopAttempt =
      previousStop !== undefined &&
      previousStop.promptMessageId === pressedPromptId
        ? (previousStop.attempt ?? 1) + 1
        : 1;
    const ownsStop = (tab: ChatTab): boolean =>
      tab.cloudStop?.attempt === stopAttempt &&
      tab.cloudStop.promptMessageId === pressedPromptId;
    pendingNativeSends
      .get(nativeSendKey({ ...sel, chatId }))
      ?.forEach((preparation) => {
        if (cloud && preparation.dispatched) return;
        preparation.cancelled = true;
      });
    keepSendsBeingStopped({ ...sel, chatId });

    set((state) =>
      updateCapturedChatTab(state, context, (tab) => ({
        ...tab,
        cancelRequestedByUser: true,
        ...(cloud
          ? {
              cloudStop: {
                phase: 'stopping' as const,
                promptMessageId: pressedPromptId,
                attempt: stopAttempt,
              },
            }
          : {}),
        ignoreNextCancellationTerminal:
          tab.forceQueuedMessageCancelPending === true
            ? tab.ignoreNextCancellationTerminal
            : undefined,
        ...(tab.autoArchive === true ? { autoArchive: undefined } : {}),
        autoArchiveToggleVisible: undefined,
      })),
    );
    if (cloud) armCloudStopRetry(context.key, chatId);

    const reloadMarker = context.activeTab?.deferredToolsReload;
    if (reloadMarker) {
      get().cancelDeferredToolsReload(
        { projectId: sel.projectId, worktreeId: sel.worktreeId, chatId },
        {
          requestId: reloadMarker.requestId,
          toolCallId: reloadMarker.toolCallId,
        },
      );
    }

    let cancelResult: ChatBackendCancelResult | undefined;
    try {
      const stopRequest = {
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        ...(cloud ? { attempt: stopAttempt } : {}),
        ...(!cloud &&
          stopFence === undefined &&
          localStopId && { localStopId }),
      };
      cancelResult =
        stopFence !== undefined
          ? await dispatchPairedStop(stopFence, stopRequest)
          : await chatBackendFor(sel).chat.cancel(stopRequest);
    } catch (error: unknown) {
      set((state) =>
        updateCapturedChatTab(state, context, (tab) => {
          const next: ChatTab = {
            ...tab,
            cancelRequestedByUser: undefined,
            forceQueuedMessageCancelPending: undefined,
            ignoreNextCancellationTerminal: undefined,
          };
          if (ownsStop(tab)) delete next.cloudStop;
          return next;
        }),
      );
      if (stopFence !== undefined && isPairedCallTimeout(error)) {
        void showUnconfirmedPairedChange(stopFence, { ...sel, chatId });
        return;
      }
      if (isCapabilityUnavailable(error)) return;
      set((state) =>
        withCommandFailedNotice(state.chatStateNotices, context.key, {
          kind: 'command_failed',
          title: STOP_FAILED_TITLE,
          message: 'Press Stop again.',
          chatId,
        }),
      );
      throw error;
    }

    if (cloud && cancelResult?.outcome !== 'stop_requested') {
      const notStopped = cancelResult?.outcome === 'not_stopped';
      set((state) =>
        updateCapturedChatTab(state, context, (tab) => {
          if (!ownsStop(tab)) return tab;
          if (!notStopped) {
            const next: ChatTab = { ...tab };
            delete next.cloudStop;
            return next;
          }
          return {
            ...tab,
            cancelRequestedByUser: undefined,
            cloudStop: {
              phase: 'not_stopped',
              promptMessageId: pressedPromptId,
              attempt: stopAttempt,
            },
          };
        }),
      );
      if (notStopped) return;
    }

    const resumableUserMessageId = cancelResult?.resumableTurn?.userMessageId;
    set((state) =>
      updateCapturedChatTab(state, context, (tab) => {
        if (resumableUserMessageId) {
          return {
            ...tab,
            stoppedTurnResume: {
              userMessageId: resumableUserMessageId,
              status: 'available',
            },
          };
        }
        if (!tab.stoppedTurnResume) return tab;
        return { ...tab, stoppedTurnResume: undefined };
      }),
    );
  },

  resumeStoppedTurn: async (target): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    const tab = context?.activeTab;
    if (!context || !tab) return;
    const offer = presentableStoppedTurnResume(tab);
    if (!offer || offer.status === 'resuming') return;
    const { selection: sel, chatId } = context;
    const requestToken = nextMsgId();
    const previousStatus = tab.status;
    const resumeKey = worktreeKey(sel);
    const sendingLease = isScopeRevisionedLive(
      get(),
      sel.projectId,
      sel.worktreeId,
    )
      ? createSendingLease(offer.userMessageId, 'resume', Date.now())
      : undefined;
    if (!sendingLease) tagStatusWrite(chatId, 'resume');

    set((state) =>
      updateCapturedChatTab(state, context, (current) => ({
        ...current,
        ...(sendingLease
          ? { sendingLease }
          : { status: 'streaming' as const, error: null }),
        cancelRequestedByUser: undefined,
        lastEventAt: Date.now(),
        stoppedTurnResume: {
          userMessageId: offer.userMessageId,
          status: 'resuming',
          requestToken,
        },
      })),
    );
    if (sendingLease) {
      scheduleSendingLeaseExpiry(resumeKey, chatId, sendingLease);
    }

    const approvalMode =
      tab.approvalMode ??
      get().approvalDefaultsCache[
        approvalDefaultCacheKey(sel.projectId, sel.worktreeId)
      ];
    const resumeBilling =
      !isWebCoreScope(sel.projectId) && !isPairedComputerId(sel.projectId)
        ? pressBilling(tab, shownBillingSource({ ...sel, chatId }))
        : undefined;
    let result: ChatResumeStoppedTurnResult;
    try {
      result = await chatBackendFor(sel).chat.resumeStoppedTurn({
        projectId: sel.projectId,
        worktreeId: sel.worktreeId,
        chatId,
        userMessageId: offer.userMessageId,
        planMode: isCoworkChatTarget(sel.projectId) ? false : tab.planMode,
        ...(approvalMode ? { approvalMode } : {}),
        ...(tab.sessionApprovalRules?.length
          ? { sessionApprovalRules: tab.sessionApprovalRules }
          : {}),
        modelConfig: tab.modelConfig,
        thinkingLevel: tab.thinkingLevel,
        model: tab.model,
        sdkSessionId: tab.sdkSessionId,
        globalInstructionsSnapshot: tab.sdkSessionId
          ? tab.globalInstructionsSnapshot
          : undefined,
        ...(tab.codexReconstructionSeedId
          ? { codexReconstructionSeedId: tab.codexReconstructionSeedId }
          : {}),
        pluginSelections: tab.pluginSelections,
        deferredToolsAllowed: tab.deferredToolsAllowed !== false,
        providerType: tab.providerType,
        executionHarness: tab.executionHarness,
        codexProposalMode: tab.proposalMode,
        ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
        ...(tab.aiCreditsRouting?.active
          ? { aiCreditsRouting: tab.aiCreditsRouting }
          : {}),
        ...(tab.subscriptionBillingOverride
          ? { subscriptionBillingOverride: true }
          : {}),
        ...(resumeBilling ? { billing: resumeBilling } : {}),
      });
    } catch {
      result = { disposition: 'failed', retryable: true };
    }

    if (sendingLease) {
      releaseSendingLease(resumeKey, chatId, sendingLease.userMessageId);
    } else {
      tagStatusWrite(chatId, 'resume');
    }
    set((state) =>
      updateCapturedChatTab(state, context, (current) => {
        if (current.stoppedTurnResume?.requestToken !== requestToken) {
          return current;
        }
        if (
          result.disposition === 'dispatched' ||
          result.disposition === 'already_dispatched' ||
          result.disposition === 'in_progress'
        ) {
          return { ...current, stoppedTurnResume: undefined };
        }
        const restored: ChatTab = {
          ...current,
          ...(!sendingLease && current.status === 'streaming'
            ? { status: previousStatus }
            : {}),
        };
        if (result.disposition === 'stale' || result.retryable === false) {
          return { ...restored, stoppedTurnResume: undefined };
        }
        return {
          ...restored,
          stoppedTurnResume: {
            userMessageId: offer.userMessageId,
            status: 'available',
            error: result.error ?? STOPPED_TURN_RESUME_FAILED_MESSAGE,
          },
        };
      }),
    );
    const stoppedHere =
      getWorktreeChatContext(get(), target)?.activeTab
        ?.cancelRequestedByUser === true;
    if (result.disposition === 'stale' && !stoppedHere) {
      useGitHubStore
        .getState()
        .addToast(STOPPED_TURN_RESUME_STALE_MESSAGE, 'info');
    }
  },

  resetToPoint: async (userMessageId, target): Promise<void> => {
    const { projectId, worktreeId, chatId } = target;
    const key = `${projectId}/${worktreeId}`;

    const response = await chatBackendFor({ projectId })
      .chat.resetToPoint({ projectId, worktreeId, chatId, userMessageId })
      .catch(ignoreUnavailable);
    if (response === undefined) return;

    set((state) => {
      const currentWc = state.worktreeChats[key];
      if (!currentWc) return state;

      const tabs = currentWc.tabs.map((tab) => {
        if (tab.id !== chatId) return tab;
        const hydratedMessages: ChatMessage[] = response.tab.messages.map(
          (msg) => ({
            id: msg.id,
            role: msg.role,
            ...(msg.hidden ? { hidden: true } : {}),
            ...(msg.silent === true
              ? {
                  silent: true,
                  ...(msg.silentInput ? { silentInput: msg.silentInput } : {}),
                }
              : {}),
            blocks: msg.blocks,
            timestamp: msg.timestamp,
            ...(msg.parentToolUseId
              ? { parentToolUseId: msg.parentToolUseId }
              : {}),
            ...(msg.attachmentPaths?.length
              ? { attachmentPaths: msg.attachmentPaths }
              : {}),
            ...(msg.attachmentPromptContexts?.length
              ? { attachmentPromptContexts: msg.attachmentPromptContexts }
              : {}),
            ...(msg.inputMode ? { inputMode: msg.inputMode } : {}),
            ...(msg.watcherFired ? { watcherFired: msg.watcherFired } : {}),
            ...(msg.agentSent ? { agentSent: msg.agentSent } : {}),
          }),
        );
        return {
          ...tab,
          messages: hydratedMessages,
          pendingRevertAttachmentPath: response.tab.pendingRevertAttachmentPath,
        };
      });

      const updated = { ...currentWc, tabs };
      return {
        worktreeChats: { ...state.worktreeChats, [key]: updated },
      };
    });
  },

  setSelectedRepoId: (selectedRepoId, target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { selection: sel, chatId, activeTab } = context;
    if (!activeTab || activeTab.kind === 'file' || activeTab.readOnly) return;
    const provisionalId =
      activeTab.provisionalFirstSend?.phase === 'preparing' &&
      activeTab.pendingUserMessages?.some(
        (message) =>
          message.id === activeTab.provisionalFirstSend?.userMessageId,
      )
        ? activeTab.provisionalFirstSend.userMessageId
        : undefined;
    if (activeTab.messages.some((message) => message.id !== provisionalId))
      return;
    const normalizedRepoId =
      selectedRepoId === WORKSPACE_ROOT_REPO_ID ? undefined : selectedRepoId;

    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        const next = { ...t };
        if (normalizedRepoId) {
          next.selectedRepoId = normalizedRepoId;
        } else {
          delete next.selectedRepoId;
        }
        return next;
      }),
    );
    if (isScopeRevisionedLive(get(), sel.projectId, sel.worktreeId)) {
      void get().dispatchChatCommand(
        { projectId: sel.projectId, worktreeId: sel.worktreeId },
        {
          type: 'chat.patch_tab_settings',
          tabId: chatId,
          patch: { selectedRepoId: normalizedRepoId ?? null },
        },
        {
          failureNotice: { title: CHAT_REPOSITORY_FAILED_TITLE, scope: 'chat' },
        },
      );
    }

    requestTabDiscovery({
      projectId: sel.projectId,
      worktreeId: sel.worktreeId,
      chatId,
      pluginSelections: activeTab.pluginSelections,
      providerType: resolveDiscoveryProviderType(activeTab),
      selectedRepoId: normalizedRepoId,
    });

    if (normalizedRepoId !== undefined) {
      void useProjectsStore
        .getState()
        .inspectRecommendedPlugins(sel.projectId, sel.worktreeId, {
          repoId: normalizedRepoId,
        });
    }
  },

  handleScheduledTerminalPrompt: (event): void => {
    noteTerminalPromptHandedOver(event.acceptedInputId);
    const key = `${event.projectId}/${event.worktreeId}`;
    const owner = localSendOwner(event.projectId);
    let rejectionReported = false;
    const reportRejection = (): void => {
      if (rejectionReported) return;
      rejectionReported = true;
      void trackChatCommand(
        chatBackendFor(event).chat.command(
          createChatCommandEnvelope(
            { projectId: event.projectId, worktreeId: event.worktreeId },
            {
              type: 'chat.reject_plan_implementation_delivery',
              chatId: event.chatId,
              userMessageId: event.userMessageId,
            },
          ),
        ),
      )
        .then((result) => {
          if (
            result.outcome !== 'applied' &&
            result.outcome !== 'already_applied'
          )
            throw new Error(
              result.reason ?? 'Terminal plan delivery refusal was rejected.',
            );
        })
        .catch((error: unknown) => {
          reportRendererConsoleError(
            'Failed to record terminal plan delivery refusal',
            { error },
          );
        });
    };
    void (async (): Promise<void> => {
      if (!get().worktreeChats[key]) {
        await get()
          .loadTabsForTarget(event.projectId, event.worktreeId)
          .catch(() => undefined);
      }
      if (!get().worktreeChats[key]) {
        reportRejection();
        return;
      }
      const fromAgent = event.agentSent !== undefined;
      const target = {
        projectId: event.projectId,
        worktreeId: event.worktreeId,
        chatId: event.chatId,
      };
      const inputMode = event.inputMode ?? 'typed';
      const options: SendMessageDispatchOptions = {
        ...(!fromAgent ? { initiationSource: 'automation' } : {}),
        ...(!fromAgent && event.automationName
          ? { automationName: event.automationName }
          : {}),
        userMessageId: event.userMessageId,
        ...(event.terminalPlanImplementation
          ? { terminalPlanImplementation: true }
          : {}),
        ...(event.acceptedInputId !== undefined
          ? { acceptedInputId: event.acceptedInputId }
          : {}),
        ...(event.hiddenContext ? { hiddenContext: event.hiddenContext } : {}),
        ...(event.agentSent ? { agentSent: event.agentSent } : {}),
        ...(event.attachmentPaths?.length
          ? { attachmentPaths: event.attachmentPaths }
          : {}),
        ...(event.attachmentPromptContexts?.length
          ? { attachmentPromptContexts: event.attachmentPromptContexts }
          : {}),
      };
      const keepUnwrittenPrompt = (): boolean => {
        const { acceptedInputId } = event;
        if (acceptedInputId === undefined) return false;
        if (event.terminalPlanImplementation) return false;
        if (event.autoResume) return false;
        if (owner === undefined || !ownsLocalSend(owner)) return false;
        const tab = get().worktreeChats[key]?.tabs.find(
          (entry) => entry.id === event.chatId,
        );
        if (!isEditableChatTab(tab) || !isClaudeTerminalBackedChatTab(tab))
          return false;
        if (isTerminalPromptSettled(tab, acceptedInputId)) return false;
        set((state) =>
          updateChatTab(state, key, event.chatId, (entry) =>
            queueKeptTerminalPrompt(entry, acceptedInputId, 'unavailable', {
              text: event.text,
              fileReferences: event.fileReferences,
              ...(options.attachmentPaths && {
                attachmentPaths: options.attachmentPaths,
              }),
              ...(options.attachmentPromptContexts && {
                attachmentPromptContexts: options.attachmentPromptContexts,
              }),
              ...(event.agentSent && { agentSent: event.agentSent }),
              inputMode,
              dispatchOptions: {
                ...toQueuedDispatchOptions(options, false),
                localAccountEpoch: owner,
              },
            }),
          ),
        );
        retryKeptTerminalPrompt(target, acceptedInputId);
        return true;
      };
      await get().sendMessage(
        event.text,
        event.fileReferences,
        target,
        inputMode,
        {
          ...options,
          ...(event.acceptedInputId !== undefined &&
            !event.terminalPlanImplementation && { localAccountEpoch: owner }),
          onPreDispatchRejected: () => {
            if (!keepUnwrittenPrompt()) reportRejection();
          },
          onDispatchRejected: reportRejection,
        },
      );
    })().catch((error: unknown) => {
      reportRejection();
      reportRendererConsoleError('Scheduled terminal delivery failed', {
        error,
      });
    });
  },
});

export const createOrderedMessagingSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatMessagingSlice
> = (set, get, store) => {
  const slice = createMessagingSlice(set, get, store);
  noticeUnsentTerminalPrompts(store);
  const send = slice.sendMessage;
  return {
    ...slice,
    sendMessage: async (text, fileReferences, target, inputMode, options) => {
      const sel = target ?? get().selectedWorktree;
      const chatId =
        target?.chatId ??
        (sel === null
          ? undefined
          : get().worktreeChats[worktreeKey(sel)]?.activeTabId);
      if (sel === null || chatId === undefined)
        return send(text, fileReferences, target, inputMode, options);
      if (!isWebCoreScope(sel.projectId)) {
        const owner = options?.localAccountEpoch;
        const release =
          owner !== undefined &&
          options?.userMessageId &&
          options.pairedFence === undefined &&
          !options.textKeptByCaller &&
          isPersonalSend(options, inputMode)
            ? holdLeavingSend({
                projectId: sel.projectId,
                worktreeId: sel.worktreeId,
                chatId,
                owner,
                userMessageId: options.userMessageId,
                text,
                fileReferences,
                attachmentPaths: options.attachmentPaths,
              })
            : undefined;
        try {
          return await send(text, fileReferences, target, inputMode, options);
        } finally {
          release?.();
        }
      }
      const held = options?.webCoreSendPress;
      const press =
        held !== undefined && isCloudSendPressed(held)
          ? held
          : pressCloudSend({ ...sel, chatId });
      try {
        await send(text, fileReferences, target, inputMode, {
          ...options,
          webCoreSendPress: press,
        });
      } finally {
        releaseUnclaimedCloudSend(press);
      }
    },
  };
};
