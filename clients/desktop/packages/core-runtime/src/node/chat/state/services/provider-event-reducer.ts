import { AI_CREDITS_REFUSED_INPUTS_MAX } from '@canopy/agent-transcript/types';
import {
  applyClaudeTranscriptEvent,
  applyCodexTranscriptEvent,
} from '@canopy/agent-transcript';
import { admittedResultCall } from '@canopy/agent-transcript/lib/admitted-result-call';
import {
  applyBotSilentTurnStamp,
  reconcileBotSilentReply,
} from '@canopy/agent-transcript/lib/bot-silence';
import {
  clearHarness,
  movesToCodex,
} from '@canopy/agent-transcript/lib/leftover-harness';
import { supersedeToolInterruptions } from '@canopy/agent-transcript/settlement';
import {
  initialChatTurnState,
  serializeChatTurnState,
  type ChatTurnRecord,
  type PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
import { mergePersistedMessagesById } from '@canopy/agent-transcript/chat-state/persisted-chat-state';
import type {
  AgentProviderType,
  ChatCoreMutation,
  ChatRuntimeState,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import { isPlanProposal } from '@canopy/protocol/canopy-core/chat-plan-review';
import { DELEGATION_TRANSCRIPT_CHAT_STREAM } from '@canopy/protocol/delegation';
import {
  remoteControlToolOccurrenceId,
  type ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import type { SessionProviderRunClassification } from '../../../agent/session/host-port';
import { isRecord } from '../../../type-guards';
import type { ChatTurnOwnershipSnapshot } from '../../queue/chat-turn-ownership';
import type {
  ChatTurnStateScope,
  ChatTurnStopStage,
} from '../../queue/chat-turn-state-handoff';
import { toolResultNeedsRead } from '../../storage/chat-transcript-artifacts';
import { isPersistedChatMessage } from '../../storage/persisted-chat-message-validation';
import { resetSessionForHarnessChange } from '../lib/chat-set-model-reducer';
import { recordedTurnEnd } from '../lib/chat-turn-ends';
import {
  succeedByAcceptedMessage,
  succeedInterruptedTurns,
} from '../lib/chat-turn-succession';
import { sameChatStateValue } from '../lib/same-chat-state-value';
import {
  isHistoryCandidate,
  isInputLedger,
  settleInputExecution,
} from './chat-input-delivery-state';
import type {
  ChatMutationOptions,
  ChatScopeKey,
  ChatStateTransactionContext,
} from './chat-state-contracts';
import type { CanonicalChatState } from './chat-state-reducer';
import type { ChatReadSelection } from './chat-state-v2-backend';
import {
  PROVIDER_EVENT_ADMISSION_MAX_BYTES,
  PROVIDER_EVENT_ADMISSION_MAX_TOOLS,
  type ToolOccurrenceAdmission,
} from './provider-event-admission';
import { prepareCodexItemFields } from './chat-transcript-field-preparation';
import { projectTurnRuntime } from './chat-turn-effects';
import { preserveSettledTurnTimers } from '../lib/settled-turn-timer-guard';
import {
  buildTabMetadataPatch,
  countTurns,
  hasPlaceholderChatTitle,
  hasVisibleTurnOutput,
  isFreshArchivedStart,
  isRecentActivityOnlyRuntime,
  mergePromptMessages,
  preserveProviderVisualReferences,
  reclassifyEmptyCompletionEnd,
  resumeArchivedChatMutations,
  retiresSupersededPlanExit,
  settleTurnEnds,
  terminalTranscriptTitle,
  transcriptState,
  turnInputAllowsNoReply,
  unacceptedEndRowIds,
  UNFINISHED_RUNTIME_STATUSES,
  type ProviderEventRuntime,
} from './provider-event-helpers';

const CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE = 'canopy_user_prompt_accepted';

export interface ProviderEventTurnPort {
  now(): number;
  receipt(scope: ChatTurnStateScope): PersistedChatTurnState | undefined;
  stageStop(
    scope: ChatTurnStateScope,
    turnId: string,
    endedAt: number,
    persisted: unknown,
  ): ChatTurnStopStage | undefined;
  stagedSnapshot(
    stage: ChatTurnStopStage,
  ): { readonly turn: PersistedChatTurnState } | undefined;
  turnRecordsNow(scope: ChatTurnStateScope): readonly ChatTurnRecord[];
  retainedTerminalTurns(
    scope: ChatTurnStateScope,
  ): ReadonlyMap<string, ChatTurnRecord> | undefined;
  turnOwnership(scope: ChatTurnStateScope): ChatTurnOwnershipSnapshot;
  rootTerminalReduced(scope: ChatTurnStateScope, turnId: string): boolean;
  classifyProviderRunEvent(
    data: unknown,
    scope: ChatTurnStateScope,
  ): SessionProviderRunClassification;
  isRootTerminalChatEventData(
    data: unknown,
    codexRootThreadId?: string,
  ): boolean;
  isSetAutoArchiveRequestedEventData(data: unknown): boolean;
  getProviderForModel(
    model: NonNullable<PersistedChatTab['model']>,
  ): AgentProviderType | undefined;
  chatTabHasStarted(tab: PersistedChatTab): boolean;
  autoMovesStartingChat(tab: PersistedChatTab): boolean;
  applyTrustedEventMetadata(
    tab: PersistedChatTab,
    data: Record<string, unknown>,
    now: number,
  ): PersistedChatTab;
  shouldResumeAutoArchivedChat(data: Record<string, unknown>): boolean;
  runtimeForEvent: ProviderEventRuntime['runtimeForEvent'];
  canFollowSettledProviderTurn: ProviderEventRuntime['canFollowSettledProviderTurn'];
}

export interface EmptyCompletionDiagnostic {
  version: 1;
  timestamp: string;
  kind: 'empty_turn_completion';
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType:
    | NonNullable<ProviderEventInput['providerType']>
    | AgentProviderType
    | 'unknown';
  emptyCompletionTurnUserMessageId: string;
  emptyCompletionDurationMs?: number;
  emptyCompletionSuppressed?: 'background_input';
}

export interface ProviderEventInput extends ChatScopeKey {
  chatId: string;
  data: unknown;
  providerType?:
    | 'claude'
    | 'codex'
    | 'ollama'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  mutationId?: string;
  source?: 'provider' | 'terminal';
  turnUserMessageId?: string;
  readonly relocateQueuedPrompt?: true;
  explicitStop?: {
    readonly userMessageId: string;
    readonly executionTurnId?: string;
  };
  botTurnOpeningMessageId?: string;
  onCommitQueued?: () => void;
  commandResult?: ChatMutationOptions['commandResult'];
  beforePublish?: () => void;
}

export interface ProviderEventReduction {
  mutations: ChatCoreMutation[];
  activityOnly: boolean;
  canonicalAdmissionRejectionReason?: string;
  canonicalAdmissionOwnerTurnUserMessageId?: string;
  shouldResolveInputHistory: boolean;
  emptyCompletionDiagnostic?: EmptyCompletionDiagnostic;
  rootTerminalTurnId?: string;
  terminalAttributionAmbiguous?: boolean;
  abandonedTurns?: string[];
  admissionTools: ToolOccurrenceAdmission[];
  admissionLimited: boolean;
}

export function projectReceiptRuntime(
  port: ProviderEventTurnPort,
  scope: ChatTurnStateScope,
  runtime: ChatRuntimeState,
  onlyRunning = false,
  receiptOverride?: PersistedChatTurnState,
): ChatRuntimeState {
  const receipt = port.receipt(scope);
  const turn =
    receiptOverride ??
    (receipt?.current
      ? receipt
      : runtime.turn?.current
        ? runtime.turn
        : (receipt ??
          runtime.turn ??
          serializeChatTurnState(initialChatTurnState())));
  const live =
    runtime.status === 'starting' ||
    runtime.status === 'streaming' ||
    runtime.status === 'awaiting_input' ||
    runtime.status === 'completing';
  if (!turn.current && (onlyRunning || !live)) return runtime;
  const { turn: _projectedTurn, ...projected } = projectTurnRuntime(
    runtime,
    turn,
    port.turnOwnership(scope),
  );
  void _projectedTurn;
  return runtime.turn === undefined
    ? projected
    : { ...projected, turn: runtime.turn };
}

export const REPLACED_SESSION_FIELD = 'canopy_replaces_session_id';
export const REPLACED_SESSION_MOVED = 'replaced_session_moved';

export function replacedSessionId(data: unknown): string | undefined {
  if (!isRecord(data) || data.type !== 'system' || data.subtype !== 'init')
    return undefined;
  const replaced = data[REPLACED_SESSION_FIELD];
  return typeof replaced === 'string' ? replaced : undefined;
}

function deliversReceiptTurnOutput(
  port: ProviderEventTurnPort,
  scope: ChatTurnStateScope,
  runtime: ChatRuntimeState,
  tab?: PersistedChatTab,
): boolean {
  const turn = port.receipt(scope) ?? runtime.turn;
  if (turn?.current) return true;
  return trailingEndedTurn(port, scope, turn, tab) !== undefined;
}

function trailingEndedTurn(
  port: ProviderEventTurnPort,
  scope: ChatTurnStateScope,
  turn: PersistedChatTurnState | undefined,
  tab?: PersistedChatTab,
): PersistedChatTurnState['lastEnded'] {
  const ended = turn?.lastEnded;
  return ended !== undefined &&
    ended.outcome !== 'cancelled' &&
    tab?.reducedRootTerminalTurnIds?.includes(ended.id) !== true &&
    !port.rootTerminalReduced(scope, ended.id)
    ? ended
    : undefined;
}

function lastEndedTurnId(
  ends: PersistedChatTab['turnEnds'],
): string | undefined {
  let latest: { id: string; endedAt: number } | undefined;
  for (const [id, end] of Object.entries(ends ?? {})) {
    if (latest === undefined || end.endedAt >= latest.endedAt)
      latest = { id, endedAt: end.endedAt };
  }
  return latest?.id;
}

function stopExecutionRecord(
  port: ProviderEventTurnPort,
  target: ChatTurnStateScope,
  turnId: string,
  receipt: PersistedChatTurnState | undefined,
): ChatTurnRecord | undefined {
  if (receipt?.lastEnded?.id === turnId) return receipt.lastEnded;
  return port.retainedTerminalTurns(target)?.get(turnId);
}

export async function reduceProviderEvent(
  current: Readonly<CanonicalChatState>,
  input: ProviderEventInput,
  mutationId: string,
  checkpoint: boolean,
  refreshCapabilities: boolean,
  capabilities: ChatSteeringCapabilities | undefined,
  messageAnchor: ChatReadSelection['messageAnchor'],
  streamDelegation: boolean,
  context: ChatStateTransactionContext,
  port: ProviderEventTurnPort,
  onStopStaged: (stage: ChatTurnStopStage) => void,
): Promise<ProviderEventReduction> {
  let activityOnly = false;
  const admissionTools: ToolOccurrenceAdmission[] = [];
  let admissionLimited = false;
  let admissionBytes = 2;
  let shouldResolveInputHistory = false;
  let canonicalAdmissionRejectionReason: string | undefined;
  let canonicalAdmissionOwnerTurnUserMessageId: string | undefined;
  let emptyCompletionDiagnostic: EmptyCompletionDiagnostic | undefined;
  let rootTerminalTurnId: string | undefined;
  let terminalAttributionAmbiguous = false;
  let abandonedTurns: string[] = [];
  const finish = (mutations: ChatCoreMutation[]): ProviderEventReduction => ({
    mutations,
    activityOnly,
    ...(canonicalAdmissionRejectionReason !== undefined
      ? { canonicalAdmissionRejectionReason }
      : {}),
    ...(canonicalAdmissionOwnerTurnUserMessageId !== undefined
      ? { canonicalAdmissionOwnerTurnUserMessageId }
      : {}),
    shouldResolveInputHistory,
    ...(emptyCompletionDiagnostic !== undefined
      ? { emptyCompletionDiagnostic }
      : {}),
    ...(rootTerminalTurnId !== undefined ? { rootTerminalTurnId } : {}),
    ...(terminalAttributionAmbiguous ? { terminalAttributionAmbiguous } : {}),
    ...(abandonedTurns.length > 0 ? { abandonedTurns } : {}),
    admissionTools,
    admissionLimited,
  });
  const data = isRecord(input.data) ? input.data : {};
  const delegation =
    data.type === 'canopy_delegation' && isRecord(data.delegation)
      ? data.delegation
      : undefined;
  const providerRunClassification = port.classifyProviderRunEvent(input.data, {
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
  });
  if (providerRunClassification.kind === 'reject') {
    canonicalAdmissionRejectionReason = providerRunClassification.reason;
    return finish([]);
  }
  if (providerRunClassification.kind === 'transcript_only') {
    const run = providerRunClassification.run;
    const item = run.item;
    const event = isRecord(data.event) ? data.event : undefined;
    const nativeItem = event && isRecord(event.item) ? event.item : undefined;
    if (
      !item ||
      !nativeItem ||
      typeof nativeItem.aggregated_output !== 'string'
    ) {
      canonicalAdmissionRejectionReason = 'late_command_identity_missing';
      return finish([]);
    }
    const lateMessageId = `codex-${item.id}`;
    if (
      messageAnchor?.messageId !== lateMessageId ||
      messageAnchor.fallbackMessageId !== run.executionUserMessageId
    ) {
      canonicalAdmissionRejectionReason = 'late_command_anchor_mismatch';
      return finish([]);
    }
    const liveTab = current.tabsFile.tabs.find(
      (candidate) => candidate.id === input.chatId,
    );
    const archivedCandidate = liveTab
      ? undefined
      : current.archivesFile.archived.find(
          (entry) =>
            entry.tab.id === input.chatId && entry.tab.autoArchive === true,
        );
    const tab = liveTab ?? archivedCandidate?.tab;
    if (!tab || tab.kind === 'file') {
      canonicalAdmissionRejectionReason = 'late_command_row_missing';
      return finish([]);
    }
    const row = tab.messages.find((message) => message.id === lateMessageId);
    if (!row) {
      canonicalAdmissionRejectionReason = 'late_command_row_missing';
      return finish([]);
    }
    if (row.codexThreadId !== run.threadId || row.codexTurnId !== run.turnId) {
      canonicalAdmissionRejectionReason = 'late_command_row_owner_mismatch';
      return finish([]);
    }
    const commandUses = row.blocks.filter(
      (block) =>
        block.type === 'tool_use' &&
        block.toolUseId === lateMessageId &&
        block.toolName === 'command',
    );
    if (commandUses.length !== 1) {
      canonicalAdmissionRejectionReason = 'late_command_tool_use_mismatch';
      return finish([]);
    }
    const matchingResultIndices: number[] = [];
    row.blocks.forEach((block, index) => {
      if (block.type === 'tool_result' && block.toolUseId === lateMessageId)
        matchingResultIndices.push(index);
    });
    if (matchingResultIndices.length > 1) {
      canonicalAdmissionRejectionReason = 'late_command_result_ambiguous';
      return finish([]);
    }
    const status = nativeItem.status;
    const exitCode = nativeItem.exit_code;
    const resultBlock: Extract<
      PersistedChatMessage['blocks'][number],
      { type: 'tool_result' }
    > = {
      type: 'tool_result',
      toolUseId: lateMessageId,
      toolName: 'command',
      output:
        nativeItem.aggregated_output.length > 0
          ? nativeItem.aggregated_output
          : status === 'completed'
            ? 'Done'
            : typeof status === 'string'
              ? status
              : '',
      isError:
        status === 'failed' ||
        status === 'declined' ||
        (typeof exitCode === 'number' && exitCode !== 0),
    };
    const matchingResultIndex = matchingResultIndices[0];
    const blocks =
      matchingResultIndex === undefined
        ? [...row.blocks, resultBlock]
        : row.blocks.map((block, index) =>
            index === matchingResultIndex ? resultBlock : block,
          );
    const updatedRow: PersistedChatMessage = { ...row, blocks };
    if (sameChatStateValue(row, updatedRow)) return finish([]);
    if (archivedCandidate) {
      return finish([
        {
          type: 'archive.upserted',
          entry: {
            ...archivedCandidate,
            tab: {
              ...tab,
              messages: tab.messages.map((message) =>
                message.id === row.id ? updatedRow : message,
              ),
            },
          },
        },
      ]);
    }
    return finish([
      {
        type: 'message.upserted',
        chatId: tab.id,
        message: updatedRow,
        afterMessageId: row.id,
      },
    ]);
  }
  let tab = current.tabsFile.tabs.find(
    (candidate) => candidate.id === input.chatId,
  );
  const archivedCandidate = tab
    ? undefined
    : current.archivesFile.archived.find(
        (entry) =>
          entry.tab.id === input.chatId && entry.tab.autoArchive === true,
      );
  const resumesArchive =
    archivedCandidate !== undefined &&
    port.shouldResumeAutoArchivedChat(data) &&
    (data.type === 'canopy_user_prompt' ||
      data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE ||
      isFreshArchivedStart(
        archivedCandidate,
        port.receipt({
          projectId: input.projectId,
          worktreeId: input.worktreeId,
          chatId: input.chatId,
        }),
      ));
  if (archivedCandidate) {
    tab = archivedCandidate.tab;
  }
  if (!tab || tab.kind === 'file') {
    throw new Error(`Provider event targets missing chat ${input.chatId}`);
  }
  if (
    streamDelegation &&
    messageAnchor &&
    tab.messages.some(
      (message) =>
        message.id === messageAnchor.messageId &&
        message.blocks.some(
          (block) =>
            block.type === 'delegated_agent_call' &&
            block.transcriptStore === DELEGATION_TRANSCRIPT_CHAT_STREAM &&
            block.delegationId === delegation?.delegationId &&
            block.runGeneration === delegation?.runGeneration,
        ),
    )
  )
    return finish([]);
  const runtime = current.runtimeByChatId[input.chatId];
  const activeTurnUserMessageId = runtime?.activeTurn?.userMessageId;
  const explicitStop = input.explicitStop;
  const stoppedAt = explicitStop ? port.now() : undefined;
  let stagedTurn: PersistedChatTurnState | undefined;
  if (explicitStop && stoppedAt !== undefined) {
    const receipt = port.receipt(input) ?? runtime?.turn;
    const live = receipt?.current;
    const stoppedId = explicitStop.userMessageId;
    const executionId = explicitStop.executionTurnId;
    if (live && live.id === executionId && live.userMessageId === stoppedId) {
      const stage = port.stageStop(input, live.id, stoppedAt, runtime?.turn);
      if (!stage) return finish([]);
      onStopStaged(stage);
      stagedTurn = port.stagedSnapshot(stage)?.turn;
    } else {
      if (live?.userMessageId === stoppedId) return finish([]);
      const ended = recordedTurnEnd(tab.turnEnds, stoppedId);
      const record =
        executionId === undefined
          ? undefined
          : stopExecutionRecord(port, input, executionId, receipt);
      const cancelledAt =
        executionId === undefined
          ? ended === 'cancelled'
            ? tab.turnEnds?.[stoppedId]?.endedAt
            : undefined
          : record?.userMessageId === stoppedId &&
              record.outcome === 'cancelled'
            ? record.endedAtMs
            : undefined;
      if (
        ended === 'cancelled' &&
        cancelledAt !== undefined &&
        tab.turnEnds?.[stoppedId]?.endedAt === cancelledAt
      ) {
        if (!isInputLedger(tab.inputDelivery)) return finish([]);
        const ledger = settleInputExecution(
          tab.inputDelivery,
          stoppedId,
          'cancelled',
          cancelledAt,
          true,
        );
        if (ledger === tab.inputDelivery) return finish([]);
        shouldResolveInputHistory = true;
        return finish([
          {
            type: 'tab.metadata_patched',
            tabId: tab.id,
            patch: { inputDelivery: ledger },
          },
        ]);
      }
      if (
        executionId !== undefined ||
        live !== undefined ||
        ended !== undefined ||
        activeTurnUserMessageId !== stoppedId ||
        runtime === undefined ||
        !UNFINISHED_RUNTIME_STATUSES.includes(runtime.status)
      )
        return finish([]);
    }
  }
  const providerTurnIsSettled =
    runtime !== undefined &&
    ['completed', 'failed', 'cancelled', 'interrupted'].includes(
      runtime.status,
    ) &&
    !deliversReceiptTurnOutput(
      port,
      {
        projectId: input.projectId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
      },
      runtime,
      tab,
    );
  const startsOrAcknowledgesTurn =
    data.type === 'canopy_user_prompt' ||
    data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE;
  const reconcilesEmptyCompletion =
    runtime?.error?.code === 'empty_completion' &&
    activeTurnUserMessageId === input.turnUserMessageId;
  const scope = {
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    chatId: input.chatId,
  };
  const staleOwner =
    activeTurnUserMessageId !== undefined &&
    activeTurnUserMessageId !== input.turnUserMessageId &&
    !(
      port
        .turnOwnership(scope)
        .dispatchOwners.some(
          (owner) => owner.userMessageId === input.turnUserMessageId,
        ) ||
      (input.turnUserMessageId !== undefined &&
        trailingEndedTurn(
          port,
          scope,
          port.receipt(scope) ?? runtime?.turn,
          tab,
        )?.userMessageId === input.turnUserMessageId)
    );
  const settledAgainstTurn =
    !explicitStop &&
    input.turnUserMessageId !== undefined &&
    !startsOrAcknowledgesTurn &&
    !reconcilesEmptyCompletion &&
    !port.canFollowSettledProviderTurn(
      data,
      input.turnUserMessageId,
      activeTurnUserMessageId,
      tab.sdkSessionId,
      false,
    ) &&
    (staleOwner || providerTurnIsSettled);
  const takesSilentTurnLateOutput =
    settledAgainstTurn &&
    !staleOwner &&
    input.turnUserMessageId !== undefined &&
    runtime?.status === 'completed' &&
    runtime.error === undefined &&
    recordedTurnEnd(tab.turnEnds, input.turnUserMessageId) === 'completed' &&
    lastEndedTurnId(tab.turnEnds) === input.turnUserMessageId &&
    !hasVisibleTurnOutput(
      tab.messages,
      input.turnUserMessageId,
      tab.turnDiffs?.[input.turnUserMessageId],
    ) &&
    turnInputAllowsNoReply(tab.messages, input.turnUserMessageId);
  if (settledAgainstTurn && !takesSilentTurnLateOutput) {
    canonicalAdmissionRejectionReason = staleOwner
      ? 'stale_turn_mismatch'
      : 'settled_turn_rejected';
    canonicalAdmissionOwnerTurnUserMessageId = activeTurnUserMessageId;
    return finish([]);
  }
  const replaced = replacedSessionId(data);
  if (replaced !== undefined && replaced !== tab.sdkSessionId) {
    canonicalAdmissionRejectionReason = REPLACED_SESSION_MOVED;
    return finish([]);
  }
  const transcriptFields = context.transcriptFields;
  const preparedCodexItem =
    transcriptFields && data.type === 'codex'
      ? await prepareCodexItemFields(transcriptFields, input.chatId, data.event)
      : undefined;
  const onToolBlock: NonNullable<
    Parameters<typeof applyClaudeTranscriptEvent>[2]['onToolBlock']
  > = (sourceToken, row, blockOrdinal, previousMessages): void => {
    if (admissionLimited || row.blocksRef !== undefined) return;
    const block = row.blocks[blockOrdinal];
    if (block.type !== 'tool_use' && block.type !== 'tool_result') return;
    const address = { rowId: row.id, blockOrdinal };
    const pairing =
      block.type === 'tool_result'
        ? admittedResultCall(
            row,
            blockOrdinal,
            previousMessages,
            block.toolUseId,
          )
        : { authoritative: true, call: address };
    if (!pairing.authoritative) return;
    const anchor = pairing.call ?? address;
    const occurrenceId = remoteControlToolOccurrenceId(
      anchor.rowId,
      anchor.blockOrdinal,
    );
    if (occurrenceId === undefined) return;
    const mapping: ToolOccurrenceAdmission = {
      sourceToken,
      occurrenceId,
      ...(pairing.call ? { call: pairing.call } : {}),
      ...(block.type === 'tool_result'
        ? {
            result: {
              ...address,
              needsRead:
                preparedCodexItem?.output.needsRead === true ||
                toolResultNeedsRead(block),
            },
          }
        : {}),
    };
    const bytes =
      Buffer.byteLength(JSON.stringify(mapping)) +
      (admissionTools.length === 0 ? 0 : 1);
    if (
      admissionTools.length >= PROVIDER_EVENT_ADMISSION_MAX_TOOLS ||
      admissionBytes + bytes > PROVIDER_EVENT_ADMISSION_MAX_BYTES
    ) {
      admissionLimited = true;
      return;
    }
    admissionBytes += bytes;
    admissionTools.push(mapping);
  };
  const now = stoppedAt ?? port.now();
  const succession =
    data.type === 'canopy_user_prompt' &&
    typeof data.canopy_turn_user_message_id === 'string'
      ? succeedInterruptedTurns(
          tab.interruptedTurns,
          data.canopy_turn_user_message_id,
          data.canopy_resumes_interrupted_turn === true,
          typeof data.canopy_resumes_user_message_id === 'string'
            ? data.canopy_resumes_user_message_id
            : undefined,
        )
      : data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE &&
          typeof data.canopy_turn_user_message_id === 'string'
        ? succeedByAcceptedMessage(tab, data.canopy_turn_user_message_id)
        : undefined;
  abandonedTurns = succession?.abandoned ?? [];
  const trustedTab = port.applyTrustedEventMetadata(tab, data, now);
  const eventTab =
    succession && succession.turns !== tab.interruptedTurns
      ? { ...trustedTab, interruptedTurns: succession.turns }
      : trustedTab;
  let base = transcriptState(eventTab, current.runtimeByChatId[input.chatId]);
  const existingPromptIndex = eventTab.messages.findIndex(
    (message) => message.id === data.canopy_turn_user_message_id,
  );
  const acceptingDrain =
    data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE &&
    input.relocateQueuedPrompt === true &&
    eventTab.messages[existingPromptIndex]?.role === 'user';
  const reordersExistingPrompt =
    (data.type === 'canopy_user_prompt' || acceptingDrain) &&
    existingPromptIndex >= 0 &&
    existingPromptIndex < eventTab.messages.length - 1;
  if (data.type === 'canopy_user_prompt' || acceptingDrain) {
    base = {
      ...base,
      messages: mergePromptMessages(
        base.messages,
        acceptingDrain
          ? { canopy_turn_user_message_id: data.canopy_turn_user_message_id }
          : data,
        (current.tabsFile.pendingQuestions ?? []).filter(
          (question) => question.chatId === input.chatId,
        ),
      ),
    };
  }
  const resentId =
    data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE &&
    typeof data.canopy_turn_user_message_id === 'string' &&
    tab.unacceptedTurnEnds?.[data.canopy_turn_user_message_id]
      ? data.canopy_turn_user_message_id
      : undefined;
  if (resentId !== undefined) {
    const stale = unacceptedEndRowIds(resentId);
    base = {
      ...base,
      messages: base.messages.filter(({ id }) => !stale.includes(id)),
    };
  }
  let messageSequence = 0;
  const createMessageId = (): string =>
    `${input.chatId}:${mutationId}:${messageSequence++}`;
  const provider =
    input.providerType ??
    tab.providerType ??
    (tab.model ? port.getProviderForModel(tab.model) : 'claude');
  const rootTurnOptions: { rootTurnMode: 'canonical-content-only' } = {
    rootTurnMode: 'canonical-content-only',
  };
  const reduced =
    data.type === 'claude_terminal_transcript_sync' &&
    Array.isArray(data.messages)
      ? {
          ...base,
          messages: mergePersistedMessagesById(
            base.messages,
            data.messages.filter(isPersistedChatMessage),
          ),
        }
      : data.type === 'codex' && isRecord(data.event)
        ? applyCodexTranscriptEvent(base, data.event, {
            now,
            ...(typeof data.canopy_turn_user_message_id === 'string'
              ? { wrapperTurnUserMessageId: data.canopy_turn_user_message_id }
              : {}),
            onToolBlock,
            toolBlockCaptureLimit: PROVIDER_EVENT_ADMISSION_MAX_TOOLS + 1,
            createMessageId,
            aiCreditsRouted: tab.aiCreditsRouted,
            childToolLiveness: { kind: 'unknown' },
            ...rootTurnOptions,
            ...(transcriptFields
              ? { transcriptStorageFormat: transcriptFields.format }
              : {}),
            ...(preparedCodexItem ? { preparedCodexItem } : {}),
          })
        : applyClaudeTranscriptEvent(base, data, {
            now,
            onToolBlock,
            toolBlockCaptureLimit: PROVIDER_EVENT_ADMISSION_MAX_TOOLS + 1,
            createMessageId,
            aiCreditsRouted: tab.aiCreditsRouted,
            childToolLiveness: { kind: 'unknown' },
            ...rootTurnOptions,
          });
  const {
    status: _status,
    error: _error,
    currentTodos: _todos,
    currentTaskTodos: _taskTodos,
    lastEventAt: _lastEventAt,
    codexThreads: _codexThreads,
    messages: reducedMessages,
    ...persistedMetadata
  } = reduced;
  void _status;
  void _error;
  void _todos;
  void _taskTodos;
  void _lastEventAt;
  void _codexThreads;
  const trustedReducedMessages = preserveProviderVisualReferences(
    tab.messages,
    applyBotSilentTurnStamp(
      input.botTurnOpeningMessageId === undefined
        ? reducedMessages
        : reconcileBotSilentReply(
            reducedMessages,
            input.botTurnOpeningMessageId,
          ),
      data,
    ),
  );
  const stickyPlanReview =
    Boolean(eventTab.trackedPlanId) &&
    eventTab.trackedPlanReviewStatus === 'pending';
  const pendingPlanSource =
    eventTab.pendingPlanExit?.source ?? eventTab.trackedPlanSource;
  const codexRootThreadId =
    typeof persistedMetadata.sdkSessionId === 'string'
      ? persistedMetadata.sdkSessionId
      : tab.sdkSessionId;
  const effectiveTurnUserMessageId =
    explicitStop?.userMessageId ??
    input.turnUserMessageId ??
    (typeof data.canopy_turn_user_message_id === 'string'
      ? data.canopy_turn_user_message_id
      : runtime?.activeTurn?.userMessageId);
  const turnHasVisibleOutput = effectiveTurnUserMessageId
    ? hasVisibleTurnOutput(
        trustedReducedMessages,
        effectiveTurnUserMessageId,
        eventTab.turnDiffs?.[effectiveTurnUserMessageId],
      )
    : undefined;
  const turnAllowsNoReply =
    turnHasVisibleOutput === false &&
    effectiveTurnUserMessageId !== undefined &&
    turnInputAllowsNoReply(trustedReducedMessages, effectiveTurnUserMessageId);
  const clearPendingPlanExit =
    (port.isRootTerminalChatEventData(input.data, codexRootThreadId) &&
      !stickyPlanReview &&
      !isPlanProposal({
        ...eventTab.pendingPlanExit,
        source: pendingPlanSource,
      })) ||
    (data.type === 'canopy_user_prompt' &&
      typeof data.canopy_turn_user_message_id === 'string' &&
      existingPromptIndex < 0 &&
      retiresSupersededPlanExit(eventTab));
  const metadataTab: PersistedChatTab = {
    ...eventTab,
    ...persistedMetadata,
    ...(hasPlaceholderChatTitle(eventTab.title)
      ? {
          title: terminalTranscriptTitle(data) ?? eventTab.title,
          automaticTitleState:
            eventTab.automaticTitleState === 'closed' ? 'closed' : 'pending',
        }
      : {}),
    providerType:
      input.providerType === 'ollama' &&
      (tab.model === undefined
        ? (tab.providerType ?? 'ollama')
        : port.getProviderForModel(tab.model)) === 'ollama'
        ? 'ollama'
        : (reduced.providerType ?? provider),
    messages: eventTab.messages,
    ...(clearPendingPlanExit ? { pendingPlanExit: undefined } : {}),
    ...(clearPendingPlanExit ? { pendingPlanExitRequestId: undefined } : {}),
  };
  if (movesToCodex(tab, metadataTab)) {
    clearHarness(metadataTab);
    metadataTab.executionHarness = 'codex';
    if (tab.sdkSessionId && metadataTab.sdkSessionId === tab.sdkSessionId)
      resetSessionForHarnessChange(tab, metadataTab);
  }
  const raisedUsageLimitBanner = persistedMetadata.llmProviderUsageLimitBanner;
  if (
    raisedUsageLimitBanner !== undefined &&
    raisedUsageLimitBanner !== eventTab.llmProviderUsageLimitBanner &&
    effectiveTurnUserMessageId !== undefined
  ) {
    metadataTab.llmProviderUsageLimitBanner = {
      ...raisedUsageLimitBanner,
      interruptedTurnId: effectiveTurnUserMessageId,
    };
  }
  const raisedRefusal = persistedMetadata.aiCreditsNoBillingSource;
  const carriedRefusal = eventTab.aiCreditsNoBillingSource;
  const refusedId = raisedRefusal?.userMessageId;
  if (
    raisedRefusal !== undefined &&
    raisedRefusal.stamped === true &&
    refusedId !== undefined &&
    (carriedRefusal?.detectedAt !== raisedRefusal.detectedAt ||
      carriedRefusal.userMessageId !== refusedId)
  ) {
    metadataTab.aiCreditsRefusedInputs = [
      ...(eventTab.aiCreditsRefusedInputs ?? []).filter(
        (entry) => entry.userMessageId !== refusedId,
      ),
      {
        userMessageId: refusedId,
        provider: raisedRefusal.provider,
        detectedAt: raisedRefusal.detectedAt,
        ...(raisedRefusal.signInResolves === true
          ? { signInResolves: true as const }
          : {}),
        ...(raisedRefusal.billingOwner === undefined
          ? {}
          : { billingOwner: raisedRefusal.billingOwner }),
      },
    ].slice(-AI_CREDITS_REFUSED_INPUTS_MAX);
  }
  if (
    data.type === 'canopy_user_prompt' &&
    existingPromptIndex < 0 &&
    !port.chatTabHasStarted(tab) &&
    port.autoMovesStartingChat(metadataTab)
  )
    delete metadataTab.modelSelectionMode;
  if (
    data.type === 'system' &&
    data.subtype === 'init' &&
    typeof data.session_id === 'string' &&
    data.session_id.length > 0 &&
    metadataTab.claudeForkSessionOnNextSend === true
  ) {
    delete metadataTab.claudeForkSessionOnNextSend;
    if (metadataTab.forkedFrom?.resumePointRequired === true) {
      metadataTab.forkedFrom = { ...metadataTab.forkedFrom };
      delete metadataTab.forkedFrom.resumePointRequired;
    }
  }
  if (
    metadataTab.providerSessions !== undefined &&
    turnHasVisibleOutput &&
    data.type !== 'turn_diff'
  ) {
    delete metadataTab.providerSessions;
  }
  const currentRuntime = current.runtimeByChatId[tab.id];
  const reducedRuntime =
    takesSilentTurnLateOutput && currentRuntime !== undefined
      ? { ...currentRuntime, lastActivityAt: now }
      : port.runtimeForEvent(
          currentRuntime,
          input.data,
          now,
          input.turnUserMessageId,
          codexRootThreadId,
          turnHasVisibleOutput,
          turnAllowsNoReply,
        );
  const eventRuntime: ChatRuntimeState =
    reducedRuntime.turn === undefined && currentRuntime?.turn !== undefined
      ? { ...reducedRuntime, turn: currentRuntime.turn }
      : reducedRuntime;
  const nextRuntime = projectReceiptRuntime(
    port,
    {
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: tab.id,
    },
    eventRuntime,
    false,
    stagedTurn,
  );
  const turnEnds = reclassifyEmptyCompletionEnd(
    metadataTab.turnEnds,
    currentRuntime,
    nextRuntime,
    effectiveTurnUserMessageId,
  );
  if (turnEnds !== metadataTab.turnEnds) metadataTab.turnEnds = turnEnds;
  const liveTurn =
    stagedTurn ??
    port.receipt({
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: tab.id,
    }) ??
    currentRuntime?.turn;
  const turnOf = (userMessageId: string | undefined): string | undefined =>
    userMessageId === undefined
      ? undefined
      : [liveTurn?.current, liveTurn?.lastEnded].find(
          (record) => record?.userMessageId === userMessageId,
        )?.id;
  if (
    metadataTab.autoArchive !== tab.autoArchive ||
    port.isSetAutoArchiveRequestedEventData(input.data)
  ) {
    const owner =
      metadataTab.autoArchive === true
        ? (turnOf(effectiveTurnUserMessageId) ?? liveTurn?.current?.id)
        : undefined;
    if (owner === undefined) delete metadataTab.autoArchiveTurnId;
    else metadataTab.autoArchiveTurnId = owner;
  }
  if (
    nextRuntime.error?.code === 'empty_completion' &&
    currentRuntime?.error?.code !== 'empty_completion' &&
    metadataTab.autoArchiveTurnId !== undefined &&
    metadataTab.autoArchiveTurnId ===
      turnOf(nextRuntime.emptyCompletionRecovery?.turnUserMessageId)
  ) {
    delete metadataTab.autoArchive;
    delete metadataTab.autoArchiveTurnId;
  }
  if (port.isRootTerminalChatEventData(input.data, codexRootThreadId)) {
    const scope = {
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: tab.id,
    };
    const receipt = stagedTurn ?? port.receipt(scope);
    const history = port.turnRecordsNow(scope);
    const candidates = new Map<
      string,
      { inputIds: Set<string>; complete: boolean; autonomous: boolean }
    >();
    const retain = (
      turnId: string,
      inputIds: readonly string[] = [],
      complete = false,
      autonomous = false,
    ): void => {
      const candidate = candidates.get(turnId) ?? {
        inputIds: new Set<string>(),
        complete: false,
        autonomous: false,
      };
      for (const id of inputIds) candidate.inputIds.add(id);
      candidate.complete ||= complete;
      candidate.autonomous ||= autonomous;
      candidates.set(turnId, candidate);
    };
    for (const id of [
      ...(runtime?.turn?.endedTurnIds ?? []),
      ...(receipt?.endedTurnIds ?? []),
    ])
      retain(id);
    for (const [id, inputIds] of Object.entries(tab.rootTurnInputIds ?? {}))
      retain(id, inputIds, true);
    for (const turn of [
      runtime?.turn?.current,
      runtime?.turn?.lastEnded,
      ...Array.from(port.retainedTerminalTurns(scope)?.values() ?? []),
      ...history,
      receipt?.current,
      receipt?.lastEnded,
    ])
      if (turn)
        retain(
          turn.id,
          [
            ...(turn.userMessageId ? [turn.userMessageId] : []),
            ...(turn.inputIds ?? []),
          ],
          turn.inputIds !== undefined || turn.userMessageId === undefined,
          turn.origin === 'autonomous',
        );
    const taggedInputId =
      explicitStop?.userMessageId ??
      input.turnUserMessageId ??
      (typeof data.canopy_turn_user_message_id === 'string'
        ? data.canopy_turn_user_message_id
        : undefined);
    const executionId =
      explicitStop?.executionTurnId ??
      (typeof data.canopy_execution_turn_id === 'string'
        ? data.canopy_execution_turn_id
        : typeof data.canopy_wake_turn_id === 'string'
          ? data.canopy_wake_turn_id
          : undefined);
    const matches =
      taggedInputId === undefined
        ? []
        : Array.from(candidates).filter(([, candidate]) =>
            candidate.inputIds.has(taggedInputId),
          );
    if (executionId !== undefined) {
      const candidate = candidates.get(executionId);
      if (
        candidate !== undefined &&
        (taggedInputId === undefined ||
          candidate.inputIds.has(taggedInputId) ||
          candidate.autonomous ||
          candidate.inputIds.size === 0 ||
          !candidate.complete)
      )
        rootTerminalTurnId = executionId;
      else terminalAttributionAmbiguous = candidates.size > 0;
    } else if (taggedInputId !== undefined) {
      if (
        matches.length === 1 &&
        (matches[0]?.[1].complete === true ||
          !Array.from(candidates).some(
            ([turnId, candidate]) =>
              turnId !== matches[0]?.[0] && !candidate.complete,
          ))
      )
        rootTerminalTurnId = matches[0]?.[0];
      else terminalAttributionAmbiguous = candidates.size > 0;
    } else if (candidates.size === 1) {
      rootTerminalTurnId = candidates.keys().next().value;
    } else {
      terminalAttributionAmbiguous = candidates.size > 1;
    }
    if (rootTerminalTurnId !== undefined)
      metadataTab.reducedRootTerminalTurnIds = Array.from(
        new Set([
          ...(metadataTab.reducedRootTerminalTurnIds ?? []),
          rootTerminalTurnId,
        ]),
      );
    if (
      effectiveTurnUserMessageId !== undefined &&
      recordedTurnEnd(metadataTab.turnEnds, effectiveTurnUserMessageId) ===
        undefined &&
      receipt?.current?.userMessageId !== effectiveTurnUserMessageId &&
      receipt?.lastEnded?.userMessageId !== effectiveTurnUserMessageId
    )
      metadataTab.turnEnds = settleTurnEnds(
        metadataTab.turnEnds,
        currentRuntime,
        nextRuntime,
        effectiveTurnUserMessageId,
        now,
      );
  }
  const mayRecoverInterruptedTurn =
    runtime?.status === 'interrupted' ||
    (effectiveTurnUserMessageId !== undefined &&
      tab.interruptedTurns?.[effectiveTurnUserMessageId] !== undefined) ||
    archivedCandidate !== undefined;
  const messages = preserveSettledTurnTimers({
    previous: tab.messages,
    next: mayRecoverInterruptedTurn
      ? supersedeToolInterruptions(trustedReducedMessages)
      : trustedReducedMessages,
    previousRuntime: runtime,
    nextRuntime,
    now,
    createMessageId,
  });
  if (
    isInputLedger(metadataTab.inputDelivery) &&
    port.isRootTerminalChatEventData(input.data, codexRootThreadId)
  ) {
    const previousInputDelivery = metadataTab.inputDelivery;
    const nextInputDelivery = settleInputExecution(
      previousInputDelivery,
      explicitStop?.userMessageId ??
        input.turnUserMessageId ??
        activeTurnUserMessageId,
      explicitStop ? 'cancelled' : nextRuntime.status,
      now,
      explicitStop !== undefined,
    );
    metadataTab.inputDelivery = nextInputDelivery;
    shouldResolveInputHistory =
      nextInputDelivery !== previousInputDelivery ||
      nextInputDelivery.rows.some((row) => isHistoryCandidate(row));
  }
  if (archivedCandidate && !resumesArchive) {
    const updatedArchivedTab = { ...metadataTab, messages };
    return finish([
      {
        type: 'archive.upserted',
        entry: {
          ...archivedCandidate,
          tab: updatedArchivedTab,
          turnCount: countTurns(updatedArchivedTab),
        },
      },
    ]);
  }
  const mutations: ChatCoreMutation[] = archivedCandidate
    ? resumeArchivedChatMutations(archivedCandidate)
    : [];
  const metadataPatch = buildTabMetadataPatch(tab, metadataTab);
  if (Object.keys(metadataPatch).length > 0) {
    mutations.push({
      type: 'tab.metadata_patched',
      tabId: tab.id,
      patch: metadataPatch,
    });
  }
  if (reordersExistingPrompt) {
    mutations.push({
      type: 'messages.replaced',
      chatId: tab.id,
      messages,
      removedMessageIds: [],
    });
  }
  const nextById = new Map(messages.map((message) => [message.id, message]));
  const currentById = new Map(
    tab.messages.map((message) => [message.id, message]),
  );
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    const existing = currentById.get(message.id);
    if (
      !existing ||
      (existing !== message &&
        JSON.stringify(existing) !== JSON.stringify(message))
    ) {
      const afterMessageId =
        !streamDelegation &&
        messageAnchor !== undefined &&
        (message.id === messageAnchor.messageId ||
          message.parentBlockId === messageAnchor.messageId)
          ? existing
            ? (messages[index - 1]?.id ?? messageAnchor.fallbackMessageId)
            : index > 0 &&
                messages
                  .slice(index + 1)
                  .some((later) => currentById.has(later.id))
              ? messages[index - 1]?.id
              : undefined
          : undefined;
      mutations.push({
        type: 'message.upserted',
        chatId: tab.id,
        message,
        ...(afterMessageId ? { afterMessageId } : {}),
      });
      if (
        !message.parentBlockId &&
        (!message.codexThreadId || message.codexThreadId === codexRootThreadId)
      ) {
        for (const block of message.blocks) {
          if (block.type !== 'text' || !block.asyncQuestion) continue;
          const { requestId, questions } = block.asyncQuestion;
          if (
            (current.tabsFile.pendingQuestions ?? []).some(
              (question) =>
                question.requestId === requestId && question.chatId === tab.id,
            )
          )
            continue;
          mutations.push({
            type: 'pending_question.upserted',
            question: {
              requestId,
              chatId: tab.id,
              delivery: 'async',
              questions: questions.map((question, index) => ({
                id: String(index),
                question: question.title,
                options: question.options ?? [],
                multiSelect: false,
                allowOther: true,
              })),
            },
          });
        }
      }
    }
  }
  for (const existing of tab.messages) {
    if (!nextById.has(existing.id)) {
      mutations.push({
        type: 'message.removed',
        chatId: tab.id,
        messageId: existing.id,
      });
    }
  }
  const suppressedEmptyCompletion =
    turnAllowsNoReply &&
    !takesSilentTurnLateOutput &&
    effectiveTurnUserMessageId !== undefined &&
    nextRuntime.status === 'completed' &&
    runtime?.status !== 'completed' &&
    port.isRootTerminalChatEventData(input.data, codexRootThreadId) &&
    !(data.type === 'result' && typeof data.local_command === 'string');
  if (suppressedEmptyCompletion) {
    emptyCompletionDiagnostic = {
      version: 1,
      timestamp: new Date(now).toISOString(),
      kind: 'empty_turn_completion',
      sessionKey: `${input.projectId}/${input.worktreeId}/${input.chatId}`,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: input.chatId,
      providerType: provider ?? 'unknown',
      emptyCompletionTurnUserMessageId: effectiveTurnUserMessageId,
      ...(typeof data.duration_ms === 'number'
        ? { emptyCompletionDurationMs: data.duration_ms }
        : {}),
      emptyCompletionSuppressed: 'background_input',
    };
  } else if (
    nextRuntime.error?.code === 'empty_completion' &&
    nextRuntime.emptyCompletionRecovery &&
    runtime?.error?.code !== 'empty_completion'
  ) {
    emptyCompletionDiagnostic = {
      version: 1,
      timestamp: new Date(now).toISOString(),
      kind: 'empty_turn_completion',
      sessionKey: `${input.projectId}/${input.worktreeId}/${input.chatId}`,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: input.chatId,
      providerType: provider ?? 'unknown',
      emptyCompletionTurnUserMessageId:
        nextRuntime.emptyCompletionRecovery.turnUserMessageId,
      ...(typeof data.duration_ms === 'number'
        ? { emptyCompletionDurationMs: data.duration_ms }
        : {}),
    };
  }
  const runtimePatch: ChatRuntimeState = {
    ...nextRuntime,
    ...(refreshCapabilities ? { steeringCapabilities: capabilities } : {}),
  };
  if (
    mutations.length === 0 &&
    !checkpoint &&
    !refreshCapabilities &&
    isRecentActivityOnlyRuntime(runtime, runtimePatch, now)
  ) {
    activityOnly = true;
    return finish(mutations);
  }
  mutations.push({
    type: 'runtime.patched',
    chatId: tab.id,
    runtime: runtimePatch,
  });
  return finish(mutations);
}
