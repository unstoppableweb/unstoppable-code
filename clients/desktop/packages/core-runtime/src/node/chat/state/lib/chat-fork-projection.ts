import type { BotChatAddress } from '@canopy/agent-transcript/chat-state/bot-discovery';
import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import { isGeneratedInputRequest } from '@canopy/agent-transcript/chat-state/input-request-kind';
import type { ProjectChatAddress } from '@canopy/agent-transcript/chat-state/project-discovery';
import type {
  ChatSendMessageRequest,
  PendingSystemInstruction,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import { settlePersistedForkMessages } from './persisted-chat-settle';

/**
 * The durable fork of a chat in its own scope (CAN-9199 S21): the pure part
 * of the desktop's `ChatStateService.forkTabCommit` for an ordinary fork, one
 * with no destination seed, no clone mode, no carried session id and no sync
 * warning. It runs inside the repository transaction, over the source as that
 * transaction reads it.
 *
 * The helpers below are ports of desktop-shared and desktop main functions
 * the daemon may not import: `clearTruncatedForkUsage`,
 * `withChatAddressChangedInstruction`, `resolveClaudeForkResumePoint`,
 * `clearOpenCodeForkPlanReview`, `prepareOpenCodeVisibleFork` and
 * `detachInputDelivery`. The CAN-9199 S21 golden pins each against its
 * desktop original.
 */

export type ChatForkAddress = ProjectChatAddress | BotChatAddress;

export interface ChatForkProjectionInput {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly source: PersistedChatTab;
  readonly targetTabId: string;
  readonly atMessageId?: string;
  readonly now: number;
  readonly createId: () => string;
  /** The agent address of a chat in this scope. */
  readonly address: (chatId: string) => ChatForkAddress;
  readonly providerForModel: (
    model: string,
  ) => PersistedChatTab['providerType'] | undefined;
}

export const CHAT_ADDRESS_CHANGED_INSTRUCTION_ID = 'chat-address-changed';

function formatAddress(address: ChatForkAddress): string {
  const owner =
    'botId' in address
      ? `botId ${JSON.stringify(address.botId)}`
      : `projectId ${JSON.stringify(address.projectId)}`;
  return `${owner}, taskId ${JSON.stringify(address.taskId)}, chatId ${JSON.stringify(address.chatId)}`;
}

/** desktop-shared `withChatAddressChangedInstruction`. */
export function withChatAddressChangedInstruction(
  instructions: PendingSystemInstruction[] | undefined,
  current: ChatForkAddress,
  previous: ChatForkAddress,
): PendingSystemInstruction[] {
  const retained = (instructions ?? []).filter(
    (instruction) => instruction.id !== CHAT_ADDRESS_CHANGED_INSTRUCTION_ID,
  );
  if (formatAddress(current) === formatAddress(previous)) return retained;
  return [
    ...retained,
    {
      id: CHAT_ADDRESS_CHANGED_INSTRUCTION_ID,
      // desktop-shared `sanitizeSystemInstructionText`.
      text: `This chat has a new address: ${formatAddress(current)}. These IDs replace any address for this chat shown earlier in this conversation. The chat it came from has the address ${formatAddress(previous)}; use that only to refer to that chat.`.replace(
        /<\/system_instruction>/gi,
        '[reserved-delimiter-removed]',
      ),
    },
  ];
}

/** desktop main `clearTruncatedForkUsage`. */
export function clearTruncatedForkUsage(
  usage: PersistedChatTab['usage'],
): void {
  if (!usage) return;
  delete usage.cursorReportedUsage;
  if (usage.reportedTurnUsage !== undefined) usage.reportedTurnUsage = null;
  if (usage.opencodeReportedUsage) {
    delete usage.opencodeReportedUsage;
    usage.contextTokens = 0;
    usage.contextWindow = 0;
  }
}

const CLAUDE_CHAIN_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasUnansweredToolUse(
  messages: readonly PersistedChatMessage[],
  anchorIndex: number,
): boolean {
  const open = new Set<string>();
  for (let index = 0; index <= anchorIndex; index += 1) {
    const message = messages[index];
    if (message?.parentToolUseId) continue;
    for (const block of message?.blocks ?? []) {
      if (block.type === 'tool_use') open.add(block.toolUseId);
      else if (block.type === 'tool_result') open.delete(block.toolUseId);
    }
  }
  return open.size > 0;
}

/** desktop-shared `resolveClaudeForkResumePoint`. */
export function resolveClaudeForkResumePoint(
  messages: readonly PersistedChatMessage[],
  atMessageId: string | undefined,
): string | undefined {
  let start = messages.length - 1;
  if (atMessageId !== undefined) {
    start = messages.findIndex((message) => message.id === atMessageId);
    if (start < 0) return undefined;
  }
  for (let index = start; index >= 0; index -= 1) {
    const claudeUuid = messages[index]?.claudeUuid;
    if (
      typeof claudeUuid !== 'string' ||
      !CLAUDE_CHAIN_UUID_PATTERN.test(claudeUuid)
    )
      continue;
    if (hasUnansweredToolUse(messages, index)) return undefined;
    return claudeUuid;
  }
  return undefined;
}

/** desktop-shared `prepareOpenCodeVisibleFork` (with its plan review clear). */
export function prepareOpenCodeVisibleFork(tab: PersistedChatTab): void {
  if (tab.forkedFrom) {
    if (tab.forkedFrom.atMessageId)
      tab.forkedFrom.modelContext = 'visible-transcript';
    else delete tab.forkedFrom.modelContext;
  }
  delete tab.pendingPlanExit;
  delete tab.pendingPlanExitRequestId;
  delete tab.trackedPlanId;
  delete tab.trackedPlanSource;
  delete tab.trackedPlanReviewStatus;
  delete tab.latestRevisionNumber;
  delete tab.hasOutstandingProposal;
}

/** desktop-shared `detachInputDelivery`. */
export function detachInputDelivery(
  tab: PersistedChatTab,
  target: { projectId: string; worktreeId: string; chatId: string },
  createId: () => string,
): PersistedChatTab['inputDelivery'] {
  if (!isInputLedger(tab.inputDelivery)) return tab.inputDelivery;
  const rows = tab.inputDelivery.rows.filter(
    (row) => row.state === 'picked-up' || !isGeneratedInputRequest(row.payload),
  );
  return {
    ...tab.inputDelivery,
    epoch: tab.inputDelivery.epoch + 1,
    rows: rows.map((row) => {
      const id = createId();
      const payload: ChatSendMessageRequest = {
        ...row.payload,
        ...target,
        userMessageId: id,
      };
      delete payload.clientUserMessageId;
      delete payload.sdkSessionId;
      delete payload.claudeForkSession;
      delete payload.codexReconstructionSeedId;
      delete payload.sessionApprovalRules;
      delete payload.approvalMode;
      delete payload.admittedApproval;
      delete payload.pluginSelections;
      delete payload.turnOverride;
      delete payload.quickTurn;
      delete payload.nativeAutomationRunInputId;
      delete payload.pendingSystemInstructions;
      delete payload.activePlan;
      delete payload.aiCreditsRouting;
      delete payload.appAdvisorContext;
      delete payload.hiddenContext;
      if (row.state !== 'picked-up') {
        delete payload.agentSent;
        delete payload.agentSenderProvenance;
      }
      delete payload.asyncQuestionId;
      delete payload.watcherFired;
      delete payload.consolidatedWatcherUserMessageIds;
      delete payload.watcherPartSnapshots;
      delete payload.deferredToolsReloadEnabledResources;
      delete payload.startsNewTrackedChat;
      const state = ['pending', 'sending', 'cancelling', 'uncertain'].includes(
        row.state,
      )
        ? ('uncertain' as const)
        : row.state === 'picked-up'
          ? ('picked-up' as const)
          : ('cancelled' as const);
      const attempts = row.attempts.map((attempt) => {
        const detached = { ...attempt };
        delete detached.submittedText;
        delete detached.payloadSnapshot;
        return detached;
      });
      return {
        ...row,
        id,
        revision: 1,
        state,
        payload,
        attempts,
        currentAttemptId: undefined,
        editResubmits: false,
        queueIntent: undefined,
        ordinaryContinuation: undefined,
        ordinaryOnly: undefined,
        notDelivered: undefined,
        reason:
          state === 'uncertain'
            ? 'Copied message history. Delivery in the source chat was not confirmed.'
            : row.reason,
      };
    }),
  };
}

/**
 * The fork tab, or `undefined` when the anchor message is not in the source.
 * Mirrors `forkTabCommit` field for field for the ordinary fork.
 */
export function projectChatFork(
  input: ChatForkProjectionInput,
): PersistedChatTab | undefined {
  const { scope, source, targetTabId, now } = input;
  const atIndex = input.atMessageId
    ? source.messages.findIndex((message) => message.id === input.atMessageId)
    : source.messages.length - 1;
  if (atIndex < 0) return undefined;
  const truncated = atIndex < source.messages.length - 1;
  const label =
    source.customTitle?.trim() ||
    source.description?.trim() ||
    source.title.trim() ||
    'Chat';
  const anchorId = input.atMessageId ?? source.messages[atIndex]?.id;
  const forkedFrom = (): NonNullable<PersistedChatTab['forkedFrom']> => ({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: source.id,
    ...(anchorId ? { atMessageId: anchorId } : {}),
  });
  const fork: PersistedChatTab = {
    ...structuredClone(source),
    id: targetTabId,
    title: label.startsWith('Fork: ') ? label : `Fork: ${label}`,
    createdAt: new Date(now).toISOString(),
    messages: settlePersistedForkMessages(
      structuredClone(source.messages.slice(0, atIndex + 1)),
      now,
    ),
    newChatStartedWatcherPending: true,
    forkedFrom: forkedFrom(),
  };
  delete fork.role;
  delete fork.customTitle;
  delete fork.mcpActivation;
  delete fork.providerSessions;
  delete fork.automaticTitleState;
  if (fork.aiCreditsRouting?.scope === 'session') delete fork.aiCreditsRouting;
  if (truncated) clearTruncatedForkUsage(fork.usage);
  const forkSource = structuredClone(source);
  if (truncated && isInputLedger(forkSource.inputDelivery)) {
    const anchorTimestamp = source.messages[atIndex]?.timestamp;
    forkSource.inputDelivery = {
      ...forkSource.inputDelivery,
      rows: forkSource.inputDelivery.rows.filter(
        (row) =>
          anchorTimestamp !== undefined && row.createdAt <= anchorTimestamp,
      ),
    };
  }
  fork.inputDelivery = detachInputDelivery(
    forkSource,
    { ...scope, chatId: fork.id },
    input.createId,
  );
  delete fork.newChatStartedWatcherFiredAt;
  delete fork.adhocMigrationSource;
  delete fork.sharedRun;
  delete fork.pendingRevertAttachmentPath;
  delete fork.scheduledSendDraft;
  delete fork.readOnly;
  delete fork.staleSessionDetected;
  delete fork.llmProviderUsageLimitBanner;
  delete fork.claudeConnectorAvailability;
  delete fork.dismissedLlmProviderUsageLimitBannerKey;
  delete fork.attentionDismissedAt;
  delete fork.autoArchive;
  delete fork.autoArchiveTurnId;
  delete fork.unread;
  delete fork.unreadMarkedManually;
  delete fork.markerRevision;
  delete fork.codexReconstructionSeedId;
  delete fork.claudeTerminal;
  fork.pendingSystemInstructions = withChatAddressChangedInstruction(
    fork.pendingSystemInstructions,
    input.address(fork.id),
    input.address(source.id),
  );
  const providerType =
    source.providerType ??
    (source.model ? input.providerForModel(source.model) : 'claude');
  const carried = source.sdkSessionId;
  const claudeFork = providerType === 'claude';
  const requiresResumePoint = claudeFork && carried !== undefined;
  const startsFresh =
    carried === undefined &&
    (truncated || source.forkedFrom?.modelContext === 'fresh');
  const resumePoint = requiresResumePoint
    ? resolveClaudeForkResumePoint(
        fork.messages,
        fork.messages[fork.messages.length - 1]?.id,
      )
    : undefined;
  if (
    claudeFork &&
    carried &&
    (!requiresResumePoint || resumePoint !== undefined)
  ) {
    fork.sdkSessionId = carried;
    fork.claudeForkSessionOnNextSend = true;
    if (requiresResumePoint && fork.forkedFrom)
      fork.forkedFrom = { ...fork.forkedFrom, resumePointRequired: true };
  } else {
    delete fork.sdkSessionId;
    delete fork.claudeForkSessionOnNextSend;
    if (claudeFork && (requiresResumePoint || startsFresh) && fork.forkedFrom)
      fork.forkedFrom = { ...fork.forkedFrom, modelContext: 'fresh' };
  }
  if (providerType === 'opencode') {
    fork.forkedFrom = forkedFrom();
    prepareOpenCodeVisibleFork(fork);
    delete fork.pendingSystemInstructions;
  }
  return fork;
}
