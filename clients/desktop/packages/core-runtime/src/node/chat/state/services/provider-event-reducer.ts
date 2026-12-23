/**
 * The provider-event reducer: one provider event in, the canonical chat
 * mutations it commits out. A host supplies its receipt-time turn state, and
 * the few host functions core-runtime cannot import, through one port. Main's
 * chat state service is its only host so far; the core-daemon frame writer
 * composes it next (CAN-9199 I2).
 */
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
import { recordedTurnEnd } from '../lib/chat-turn-ends';
import { succeedInterruptedTurns } from '../lib/chat-turn-succession';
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
  retiresSupersededPlanExit,
  settleTurnEnds,
  terminalTranscriptTitle,
  transcriptState,
  turnInputAllowsNoReply,
  unacceptedEndRowIds,
  UNFINISHED_RUNTIME_STATUSES,
  type ProviderEventRuntime,
} from './provider-event-helpers';

/** `CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE` (desktop-shared types). */
const CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE = 'canopy_user_prompt_accepted';

/**
 * The reducer's host: receipt-time turn state, which main reads from its
 * `ChatTurnStateHandoff`, and host functions core-runtime cannot import.
 */
export interface ProviderEventTurnPort {
  now(): number;
  /** Receipt-time turn state; undefined while loading or Stop-staged. */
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
  /** Latest retained record per turn, including intermediate executions. */
  turnRecordsNow(scope: ChatTurnStateScope): readonly ChatTurnRecord[];
  /** Terminal turns retained past their receipt, by turn id. */
  retainedTerminalTurns(
    scope: ChatTurnStateScope,
  ): ReadonlyMap<string, ChatTurnRecord> | undefined;
  turnOwnership(scope: ChatTurnStateScope): ChatTurnOwnershipSnapshot;
  /** Whether this host committed the turn's root terminal event. */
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

/** The fields of main's session diagnostic record this reducer writes. */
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
  /**
   * The empty end was recorded as a normal completion because background
   * input started the turn (CAN-10314), so support can still count it.
   */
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
  explicitStop?: {
    readonly userMessageId: string;
    readonly executionTurnId?: string;
  };
  /**
   * Set when the event belongs to a turn that runs with the Bot rules: the
   * user message that opened it. Its latest `[SILENCE]` reply is then marked
   * silent in this event's own write (BOTS-05).
   */
  botTurnOpeningMessageId?: string;
  /**
   * Called once the event's commit holds its place in the scope's commit
   * order. Its producer may then submit its next event without waiting for
   * this commit to be durable (group commit); see
   * `lib/session-event-commit-pipeline.ts`.
   */
  onCommitQueued?: () => void;
  /** A command receipt that becomes durable with this event's commit. */
  commandResult?: ChatMutationOptions['commandResult'];
  /**
   * Runs at the event's commit point, after the transaction's mutations are
   * built and before they publish; a throw publishes nothing. A remote
   * sender's prompt holds its pairing check here (CAN-7877). Omitted, the
   * event commits exactly as before.
   */
  beforePublish?: () => void;
}

export interface ProviderEventReduction {
  mutations: ChatCoreMutation[];
  activityOnly: boolean;
  canonicalAdmissionRejectionReason?: string;
  canonicalAdmissionOwnerTurnUserMessageId?: string;
  shouldResolveInputHistory: boolean;
  emptyCompletionDiagnostic?: EmptyCompletionDiagnostic;
  /** Canonical mode: the receipt turn this root terminal ends; fenced once committed. */
  rootTerminalTurnId?: string;
  terminalAttributionAmbiguous?: boolean;
  /** Interrupted turns this prompt started instead of resuming. */
  abandonedTurns?: string[];
  /** Tool occurrences this event's committed blocks map to, for the Portal. */
  admissionTools: ToolOccurrenceAdmission[];
  /** A mapping bound stopped the capture; the excess stays preview-only. */
  admissionLimited: boolean;
}

/**
 * Canonical mode: an event can report its own failure, but only canonical
 * state starts, runs or revives a root turn. While a canonical turn runs,
 * status and the active turn come from receipt-time state. The durable
 * `turn` stays as committed; only a handoff snapshot advances it.
 */
export function projectReceiptRuntime(
  port: ProviderEventTurnPort,
  scope: ChatTurnStateScope,
  runtime: ChatRuntimeState,
  /** Host writers: project only while a canonical turn runs. */
  onlyRunning = false,
  receiptOverride?: PersistedChatTurnState,
): ChatRuntimeState {
  // Receipt state can still be loading, and an end receipt precedes its
  // durable settle: a running committed turn stays authoritative until the
  // snapshot that settles it commits, together with its timer close.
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

/**
 * Canonical status follows lifecycle receipts, which precede delivery of a
 * turn's own output: a committed settled status is not yet a settled
 * provider stream. Output is admitted (content only) while a receipt turn
 * runs, and for the turn that just ended on its own until its root terminal
 * event is reduced; a stopped turn's output, and later frames, are not.
 */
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

/**
 * The turn that just ended on its own, while its root terminal is still
 * unreduced. Receipt runs ahead of admission, so its last frames can arrive
 * after the next turn's start commits; they are still that turn's output.
 */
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

/**
 * The turn whose end the chat recorded last, by end time. On a tie the later
 * entry wins: entries keep the order their ends were first recorded in.
 */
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
  let admissionBytes = 2; // JSON array brackets, plus separators below.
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
      // Same fallback as the shared parser's command_execution result.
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
  // Canonically only a host prompt or a fresh start after the archive cutoff
  // restores the chat; content shape alone is replayable (contracts §5).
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
  // The own-card point lookup also hydrates paged-out/restarted cards.
  // Stream rows are immutable after creation, including in archives;
  // descriptor publication, not ingestion, owns their durable display.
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
  // Only a current turn admits settled content (contracts §1): a revival
  // flag or an untagged continuation is not one.
  const startsOrAcknowledgesTurn =
    data.type === 'canopy_user_prompt' ||
    data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE;
  const reconcilesEmptyCompletion =
    runtime?.error?.code === 'empty_completion' &&
    activeTurnUserMessageId === input.turnUserMessageId;
  // Canonical binding can name a merged steer instead of the dispatch that
  // started the turn; a dispatch that still holds its owner is not stale,
  // and neither is the trailing output of the turn that just ended.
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
  // A turn background input started can end without a reply (CAN-10314); its
  // late output is still its reply, as empty-completion recovery takes it for
  // a person's turn. Only for the turn that ended last, and only while it
  // still shows nothing: once any reply follows its prompt, it takes no more.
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
  // Format 4 scopes only: stream a final Codex tool body into its
  // artifact here, under this transaction, so the reducer below never
  // builds the whole body. Absent port: unchanged legacy reduction.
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
  const reordersExistingPrompt =
    data.type === 'canopy_user_prompt' &&
    existingPromptIndex >= 0 &&
    existingPromptIndex < eventTab.messages.length - 1;
  if (data.type === 'canopy_user_prompt') {
    base = {
      ...base,
      messages: mergePromptMessages(
        base.messages,
        data,
        (current.tabsFile.pendingQuestions ?? []).filter(
          (question) => question.chatId === input.chatId,
        ),
      ),
    };
  }
  // A prompt sent again and accepted no longer failed (CAN-9973).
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
  // Canonical turn state owns root timers and status; the parser folds content.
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
            // CAN-5727: Codex names the turn's input on the wrapper.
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
  // A Bot's silent turn (BOTS-05) is stamped on its root terminal event by
  // the turn's owner; the stamp marks the final reply `silent` for every
  // harness. While the turn runs, its latest `[SILENCE]` reply is marked in
  // the write that stores it: the turn's lifecycle end can close its timer
  // before the stamped terminal event commits.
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
  // Read only when the turn shows nothing, the one case it decides.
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
    // A provider prompt that first writes an admitted send retires its
    // waiting request (CAN-5431). A replayed
    // prompt is already committed and leaves any newer request alone.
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
    providerType: reduced.providerType ?? provider,
    messages: eventTab.messages,
    ...(clearPendingPlanExit ? { pendingPlanExit: undefined } : {}),
    ...(clearPendingPlanExit ? { pendingPlanExitRequestId: undefined } : {}),
  };
  // A notice this event raised names the turn it interrupted, so an
  // acceptance ends only earlier interruptions, after a restart too
  // (CAN-8555 I2).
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
  // CAN-5727: a refusal this event raised also joins the chat's refused
  // inputs, which outlive the mark a later turn clears. A mark carried from
  // an earlier event is not raised again.
  const raisedRefusal = persistedMetadata.aiCreditsNoBillingSource;
  const carriedRefusal = eventTab.aiCreditsNoBillingSource;
  const refusedId = raisedRefusal?.userMessageId;
  if (
    raisedRefusal !== undefined &&
    // Only main's own billing verdict holds a schedule, never error text.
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
  // The prompt that starts the chat turns off an Auto that would move it
  // to another provider (CAN-8186, CAN-8210). It has no pairing check of
  // its own: it rides this prompt commit. A remote send's pairing is
  // checked before its provider handoff; this commit can follow a handoff
  // whose pairing has gone since, and the clear only records that the turn
  // ran manual on the chat's provider, granting nothing.
  if (
    data.type === 'canopy_user_prompt' &&
    existingPromptIndex < 0 &&
    !port.chatTabHasStarted(tab) &&
    port.autoMovesStartingChat(metadataTab)
  )
    delete metadataTab.modelSelectionMode;
  // Init publishes the child's own session id. Consume the one-shot
  // source cutoff in that same durable commit: compatibility callbacks
  // run after ingestion and can already see the new id, so they cannot
  // reliably distinguish a pending fork from an initialized child.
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
  // Output from the active provider advances the conversation past what
  // every parked session holds, including a hidden continuation that adds
  // no user turn, so none of them can be resumed any more (CAN-6445).
  if (metadataTab.providerSessions !== undefined && turnHasVisibleOutput) {
    delete metadataTab.providerSessions;
  }
  const currentRuntime = current.runtimeByChatId[tab.id];
  // That late output is content only: the turn it belongs to stays ended, so
  // its status, error, active turn and session stay as its end left them.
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
  // The auto-archive marker belongs to one turn (CAN-6014): the event's own
  // turn when its agent sets it, else the one running now.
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
  // An empty completion fails its turn, so it drops that turn's marker like
  // any other failed turn.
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
      // An autonomous or unbound execution's tag is only the anchor it ran
      // under (a Codex provider-owned run's), so its marker decides.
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
      // A complete owner's recorded inputs prove the match; candidates with
      // unknown inputs (turns from before input retention) then can't take it.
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
    // A turn that failed before its provider started it has no canonical
    // turn to record its end, so its terminal records it, as develop did.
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
  // The shared reducer reopens a settled turn's timer in place; main
  // never commits that edit to settled history (see the guard).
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
    ? [
        {
          type: 'archive.removed',
          archiveEntryId: archivedCandidate.tab.id,
          chatId: archivedCandidate.tab.id,
        },
        { type: 'tab.created', tab: archivedCandidate.tab },
      ]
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
      // A delegation card and its rows can update after this window or
      // a renderer page has moved on. Position them so neither storage
      // nor a client appends them to the tail. Storage ignores the
      // position for rows it already holds.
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
          // Started/completed/replayed events share one durable request.
          // Settled records are deliberately retained so replay cannot
          // make a previously answered or dismissed question actionable.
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
  // Every commit journals and rewrites the scope indexes, so an event
  // whose only change is a fresher lastActivityAt is not committed; the
  // next other commit, or the persist interval, carries it. Turn-boundary
  // events always commit: their mutation IDs record prompt acceptance.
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
