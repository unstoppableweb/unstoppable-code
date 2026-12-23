/**
 * Helpers of the provider-event reducer, moved from main's
 * chat-state-service.ts (CAN-9199 I1a and I1-0b): pure transcript and
 * runtime helpers, and createProviderEventRuntime over an audit port. Main
 * imports them back; the daemon frame writer will share them.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CHILD_TOOLS_ENDED_EVENT_TYPE,
  claudeResultErrorMessage,
} from '@canopy/agent-transcript';
import type { TranscriptReducerState } from '@canopy/agent-transcript';
import {
  defineChatTabMetadataProperty,
  isSafeChatTabMetadataKey,
} from '@canopy/agent-transcript/chat-state/chat-tab-metadata';
import type {
  ArchivedChatEntry,
  ChatRuntimeState,
  ChatTabMetadataPatch,
  PersistedChatMessage,
  PersistedChatTab,
  PersistedPendingQuestion,
} from '@canopy/agent-transcript/chat-state/types';
import {
  unacceptedTurnTimerId,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';
import type { PersistedChatTurnState } from '@canopy/agent-transcript/turn';
import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
import { isPlanProposal } from '@canopy/protocol/canopy-core';
import { chatAgentSent } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { isRecord } from '../../../type-guards';
import {
  SHOW_VISUAL_TOOL_KEY,
  type VisualToolIdentityResolver,
} from '../../storage/chat-visual-contracts';
import { isPersistedChatMessage } from '../../storage/persisted-chat-message-validation';
import {
  recordedTurnEnd,
  withTurnEnd,
  withoutTurnEnd,
  type TurnEnds,
} from '../lib/chat-turn-ends';
import type { ChatScopeKey } from './chat-state-contracts';

/** The fields of main's `ProviderEventInput` these helpers read. */
export interface ProviderEventScopeInput extends ChatScopeKey {
  chatId: string;
  data: unknown;
  providerType?: string;
  mutationId?: string;
}

/** Same shape as main's `VisualToolTarget` (services/visual-tool-identity). */
export interface VisualToolTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

function isSuccessfulToolResult(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === 'tool_result' &&
    value.isError !== true &&
    value.is_error !== true
  );
}

function hasSuccessfulToolResult(value: unknown): boolean {
  return Array.isArray(value) && value.some(isSuccessfulToolResult);
}

function cursorSnapshotHasToolResult(data: Record<string, unknown>): boolean {
  if (
    hasSuccessfulToolResult(data.content) ||
    hasSuccessfulToolResult(data.blocks)
  )
    return true;
  if (!isRecord(data.message)) return false;
  return (
    hasSuccessfulToolResult(data.message.content) ||
    hasSuccessfulToolResult(data.message.blocks)
  );
}

function cursorPatchHasToolResult(data: Record<string, unknown>): boolean {
  if (!Array.isArray(data.patches)) return false;
  return data.patches.some(
    (patch) => isRecord(patch) && isSuccessfulToolResult(patch.block),
  );
}

/**
 * The ACP harnesses whose sessions record trusted ShowVisual invocations in
 * a turn ledger.
 */
function isAcpVisualProvider(provider: unknown): boolean {
  return provider === 'cursor' || provider === 'opencode';
}

/** True only for native provider result events that can safely admit visuals. */
export function isNativeVisualToolResultEvent(event: {
  providerType?: string;
  source?: string;
  data: unknown;
}): boolean {
  if (event.source === 'terminal' || !isRecord(event.data)) return false;
  const data = event.data;
  if (
    data.type === 'claude_terminal_transcript_sync' ||
    data.type === 'result' ||
    data.type === 'error'
  )
    return false;
  if (event.providerType === 'claude' && data.type === 'user') {
    const message = isRecord(data.message) ? data.message : undefined;
    return (
      hasSuccessfulToolResult(message?.content) ||
      hasSuccessfulToolResult(data.content)
    );
  }
  if (event.providerType === 'codex' && data.type === 'codex') {
    if (!isRecord(data.event) || data.event.type !== 'item.completed')
      return false;
    const item = data.event.item;
    return (
      isRecord(item) &&
      item.type === 'dynamic_tool_call' &&
      item.success !== false &&
      item.status !== 'failed' &&
      item.status !== 'error'
    );
  }
  if (
    !isAcpVisualProvider(event.providerType) &&
    !isAcpVisualProvider(data.provider)
  )
    return false;
  if (data.type === 'canopy_assistant_patch')
    return cursorPatchHasToolResult(data);
  return data.type === 'assistant' && cursorSnapshotHasToolResult(data);
}

/** Resolves only an exact injected provider tool name; empty is fail-closed. */
export function createShowVisualToolKeyResolver(
  knownToolNames: ReadonlySet<string>,
): VisualToolIdentityResolver {
  return (call) =>
    call.toolName !== undefined && knownToolNames.has(call.toolName)
      ? SHOW_VISUAL_TOOL_KEY
      : undefined;
}

export function visualResolverForEvent(
  input: ProviderEventScopeInput,
  claudeToolNames: ReadonlySet<string>,
  codexToolNames: ReadonlySet<string>,
  cursorToolUse?: (target: VisualToolTarget, toolUseId: string) => boolean,
): VisualToolIdentityResolver {
  const data = isRecord(input.data) ? input.data : {};
  if (input.providerType === 'claude' && data.type === 'user')
    return createShowVisualToolKeyResolver(claudeToolNames);
  if (input.providerType === 'codex' && data.type === 'codex')
    return (call) =>
      call.codexCallId && call.toolName && codexToolNames.has(call.toolName)
        ? SHOW_VISUAL_TOOL_KEY
        : undefined;
  if (
    (isAcpVisualProvider(input.providerType) ||
      (input.providerType === undefined &&
        isAcpVisualProvider(data.provider))) &&
    (data.type === 'canopy_assistant_patch' || data.type === 'assistant')
  ) {
    const target = {
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: input.chatId,
    };
    return (call) =>
      cursorToolUse?.(target, call.toolUseId)
        ? SHOW_VISUAL_TOOL_KEY
        : undefined;
  }
  return () => undefined;
}

/** The rows an unaccepted end adds after its prompt. */
export function unacceptedEndRowIds(userMessageId: string): string[] {
  return [
    unsentPromptErrorId(userMessageId),
    unacceptedTurnTimerId(userMessageId),
  ];
}

export function eventMutationId(input: ProviderEventScopeInput): string {
  if (input.mutationId) return input.mutationId;
  return createHash('sha256')
    .update(input.projectId)
    .update('\u0000')
    .update(input.worktreeId)
    .update('\u0000')
    .update(input.chatId)
    .update('\u0000')
    .update(JSON.stringify(input.data))
    .digest('hex');
}

export function transcriptState(
  tab: PersistedChatTab,
  runtime: ChatRuntimeState | undefined,
): TranscriptReducerState {
  return {
    messages: tab.messages,
    status:
      runtime?.status === 'failed'
        ? 'error'
        : runtime &&
            ['starting', 'streaming', 'awaiting_input', 'completing'].includes(
              runtime.status,
            )
          ? 'streaming'
          : 'idle',
    error: runtime?.error?.message ?? null,
    planMode: tab.planMode ?? false,
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.sdkSessionId ? { sdkSessionId: tab.sdkSessionId } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.usage ? { usage: tab.usage } : {}),
    ...(tab.agentUsage ? { agentUsage: tab.agentUsage } : {}),
    ...(tab.claudeConnectorAvailability
      ? { claudeConnectorAvailability: tab.claudeConnectorAvailability }
      : {}),
    ...(tab.llmProviderUsageLimitBanner
      ? { llmProviderUsageLimitBanner: tab.llmProviderUsageLimitBanner }
      : {}),
  };
}

export function mergePromptMessages(
  messages: readonly PersistedChatMessage[],
  data: Record<string, unknown>,
  pendingQuestions: readonly PersistedPendingQuestion[] = [],
): PersistedChatMessage[] {
  const next = [...messages];
  const imported = Array.isArray(data.canopy_persisted_messages)
    ? data.canopy_persisted_messages
    : [];
  for (const candidate of imported) {
    if (!isPersistedChatMessage(candidate)) continue;
    const question = pendingQuestions.find(
      (pending) =>
        pending.answeredAt !== undefined &&
        (pending.requestId === data.canopy_async_question_id ||
          ('answerUserMessageId' in pending &&
            pending.answerUserMessageId === data.canopy_turn_user_message_id)),
    );
    const answers = question?.answers;
    const message: PersistedChatMessage =
      question && answers && candidate.id === data.canopy_turn_user_message_id
        ? {
            ...candidate,
            blocks: candidate.blocks.map((block) =>
              block.type === 'text'
                ? {
                    ...block,
                    asyncQuestionAnswer: {
                      requestId: question.requestId,
                      startsTurn: true,
                      answers,
                    },
                    ...(block.steering
                      ? {
                          steering: {
                            ...block.steering,
                            startsTurn: true,
                          },
                        }
                      : {}),
                  }
                : block,
            ),
          }
        : candidate;
    const index = next.findIndex((current) => current.id === message.id);
    if (index < 0) next.push(message);
    else {
      const existing = next[index];
      if (!existing) {
        next.push(message);
        continue;
      }
      const answerBlock = existing.blocks.find(
        (block) => block.type === 'text' && block.asyncQuestionAnswer,
      );
      const asyncQuestionAnswer =
        answerBlock?.type === 'text'
          ? answerBlock.asyncQuestionAnswer
          : undefined;
      const steering =
        answerBlock?.type === 'text' ? answerBlock.steering : undefined;
      const withAnswerDecoration: PersistedChatMessage = asyncQuestionAnswer
        ? {
            ...message,
            blocks: message.blocks.map((block) =>
              block.type === 'text'
                ? {
                    ...block,
                    asyncQuestionAnswer,
                    ...(steering
                      ? {
                          steering: {
                            ...steering,
                            startsTurn: asyncQuestionAnswer.startsTurn,
                          },
                        }
                      : {}),
                  }
                : block,
            ),
          }
        : message;
      const {
        inputMode: candidateInputMode,
        userMessageSource: candidateUserMessageSource,
        timestamp: _candidateTimestamp,
        ...candidateFields
      } = withAnswerDecoration;
      void _candidateTimestamp;
      const normalized: PersistedChatMessage = {
        ...candidateFields,
        timestamp: existing.timestamp,
        ...(existing.userMessageSource !== undefined
          ? { userMessageSource: existing.userMessageSource }
          : candidateUserMessageSource !== undefined
            ? { userMessageSource: candidateUserMessageSource }
            : {}),
        ...(existing.inputMode !== undefined
          ? { inputMode: existing.inputMode }
          : candidateInputMode !== undefined && candidateInputMode !== 'typed'
            ? { inputMode: candidateInputMode }
            : {}),
        ...(existing.autoResume !== undefined
          ? { autoResume: existing.autoResume }
          : {}),
        ...(existing.watcherFired !== undefined
          ? { watcherFired: existing.watcherFired }
          : {}),
        ...(existing.attachmentPaths !== undefined
          ? { attachmentPaths: existing.attachmentPaths }
          : {}),
        ...(existing.attachmentPromptContexts !== undefined
          ? { attachmentPromptContexts: existing.attachmentPromptContexts }
          : {}),
        // Another computer's input stays marked (CAN-8335).
        ...(existing.remoteInput === true ? { remoteInput: true } : {}),
      };
      next[index] = isSamePersistedValue(existing, normalized)
        ? existing
        : normalized;
    }
  }
  // Only a real user-prompt event establishes a new turn. Queued prompts and
  // answers may have been submitted during an earlier turn; move their boundary
  // to the actual dispatch position while retaining structured answer data.
  const promptIndex = next.findIndex(
    (message) => message.id === data.canopy_turn_user_message_id,
  );
  const prompt = next[promptIndex];
  if (
    prompt &&
    (promptIndex < next.length - 1 ||
      prompt.blocks.some(
        (block) =>
          block.type === 'text' &&
          block.asyncQuestionAnswer?.startsTurn === false,
      ))
  ) {
    next.splice(promptIndex, 1);
    next.push({
      ...prompt,
      blocks: prompt.blocks.map((block) =>
        block.type === 'text' && block.asyncQuestionAnswer
          ? {
              ...block,
              asyncQuestionAnswer: {
                ...block.asyncQuestionAnswer,
                startsTurn: true,
              },
              ...(block.steering
                ? {
                    steering: {
                      ...block.steering,
                      startsTurn: true,
                    },
                  }
                : {}),
            }
          : block,
      ),
    });
  }
  return next;
}

/**
 * Structural equality of persisted JSON data, independent of key order and
 * object prototypes; an undefined member is equivalent to an absent one.
 */
export function isSamePersistedValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => isSamePersistedValue(item, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(
    (key) => right[key] !== undefined,
  );
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => isSamePersistedValue(left[key], right[key]))
  );
}

const NON_METADATA_TAB_KEYS = new Set([
  'id',
  'messages',
  'createdAt',
  'kind',
  'filePath',
  'role',
]);

/**
 * Build the smallest canonical mutation for provider-owned tab metadata.
 * Provider reduction intentionally carries the existing transcript alongside
 * metadata, but journaling that whole tab turns every usage/session update
 * into an O(transcript) record. Missing optional fields are encoded as null so
 * replay removes them rather than retaining stale metadata.
 */
export function buildTabMetadataPatch(
  current: PersistedChatTab,
  next: PersistedChatTab,
): ChatTabMetadataPatch {
  const patch: ChatTabMetadataPatch = {};
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
  for (const key of Array.from(keys)) {
    if (!isSafeChatTabMetadataKey(key) || NON_METADATA_TAB_KEYS.has(key)) {
      continue;
    }
    const currentValue: unknown = Reflect.get(current, key);
    const nextValue: unknown = Reflect.get(next, key);
    if (isDeepStrictEqual(currentValue, nextValue)) continue;
    defineChatTabMetadataProperty(
      patch,
      key,
      nextValue === undefined ? null : nextValue,
    );
  }
  return patch;
}

/**
 * A fresh start for this auto-archive incarnation: not the turn it closed,
 * not a recovered restart, and started after its cutoff. A legacy or unknown
 * fence authorizes no automatic restoration.
 */
export function isFreshArchivedStart(
  entry: ArchivedChatEntry | undefined,
  turn: Pick<PersistedChatTurnState, 'current'> | undefined,
): boolean {
  const fence = entry?.turnFence;
  const start = turn?.current;
  return (
    entry?.tab.autoArchive === true &&
    fence?.version === 1 &&
    start !== undefined &&
    start.id !== fence.closedTurnId &&
    start.origin !== 'restart' &&
    start.startedAtMs > fence.archivedAtMs
  );
}

/** A new turn retires the tab's waiting non-proposal plan request. */
function retiresSupersededPlanExit(tab: PersistedChatTab | undefined): boolean {
  return (
    tab?.pendingPlanExit !== undefined &&
    !isPlanProposal({
      ...tab.pendingPlanExit,
      source: tab.pendingPlanExit.source ?? tab.trackedPlanSource,
    })
  );
}

/** Longest a streaming chat's persisted runtime.lastActivityAt may lag. */
const PROVIDER_ACTIVITY_PERSIST_INTERVAL_MS = 10_000;

/** Restores trusted prior refs and strips any ref supplied by parsed data. */
export function preserveProviderVisualReferences(
  previousMessages: readonly PersistedChatMessage[],
  reducedMessages: readonly PersistedChatMessage[],
): PersistedChatMessage[] {
  const refsByMessageAndTool = new Map<
    string,
    Map<string, PersistedVisualReference>
  >();
  for (const message of previousMessages)
    for (const block of message.blocks) {
      if (block.type !== 'tool_result' || !block.visualRef) continue;
      const refs =
        refsByMessageAndTool.get(message.id) ??
        new Map<string, PersistedVisualReference>();
      refs.set(block.toolUseId, block.visualRef);
      refsByMessageAndTool.set(message.id, refs);
    }
  return reducedMessages.map((message) => {
    let changed = false;
    const blocks = message.blocks.map((block) => {
      if (block.type !== 'tool_result') return block;
      const trustedRef = refsByMessageAndTool
        .get(message.id)
        ?.get(block.toolUseId);
      if (trustedRef) {
        if (block.visualRef === trustedRef) return block;
        changed = true;
        return { ...block, visualRef: trustedRef };
      }
      if (!block.visualRef) return block;
      const { visualRef: _untrusted, ...safe } = block;
      void _untrusted;
      changed = true;
      return safe;
    });
    return changed ? { ...message, blocks } : message;
  });
}

function initialChatTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const title = firstLine ?? 'New chat';
  return title.slice(0, 40) + (title.length > 40 ? '...' : '');
}

function hasPlaceholderChatTitle(title: string): boolean {
  const normalized = title.trim().toLowerCase();
  return normalized === '' || normalized === 'new chat';
}

function terminalTranscriptTitle(
  data: Record<string, unknown>,
): string | undefined {
  if (
    data.type !== 'claude_terminal_transcript_sync' ||
    !Array.isArray(data.messages)
  ) {
    return undefined;
  }
  for (const candidate of data.messages) {
    if (!isPersistedChatMessage(candidate) || candidate.role !== 'user') {
      continue;
    }
    const text = candidate.blocks
      .filter(
        (
          block,
        ): block is Extract<
          (typeof candidate.blocks)[number],
          { type: 'text' }
        > => block.type === 'text',
      )
      .map((block) => block.text)
      .join('')
      .trim();
    if (text) return initialChatTitle(text);
  }
  return undefined;
}

const UNFINISHED_RUNTIME_STATUSES: readonly string[] = [
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
];

/**
 * The chat's turn ends after a runtime commit: a turn whose runtime settles
 * records how it ended, and a turn that runs again drops its record. A
 * settled runtime that stays settled records nothing, since a terminal
 * runtime no longer names the turn it settled.
 */
function settleTurnEnds(
  ends: TurnEnds | undefined,
  previous: ChatRuntimeState | undefined,
  next: ChatRuntimeState,
  turnUserMessageId: string | undefined,
  endedAt: number,
): TurnEnds | undefined {
  if (UNFINISHED_RUNTIME_STATUSES.includes(next.status)) {
    return next.activeTurn
      ? withoutTurnEnd(ends, next.activeTurn.userMessageId)
      : ends;
  }
  const outcome =
    next.status === 'completed' ||
    next.status === 'failed' ||
    next.status === 'cancelled'
      ? next.status
      : undefined;
  if (!outcome || !turnUserMessageId) return ends;
  const settles =
    previous === undefined ||
    !['completed', 'failed', 'cancelled'].includes(previous.status) ||
    (previous.activeTurn?.userMessageId === turnUserMessageId &&
      previous.status !== outcome);
  return settles
    ? withTurnEnd(ends, turnUserMessageId, outcome, endedAt)
    : ends;
}

/** The turn the runtime holds as an empty completion, which failed. */
function emptyCompletionTurn(
  runtime: ChatRuntimeState | undefined,
): string | undefined {
  return runtime?.error?.code === 'empty_completion'
    ? runtime.emptyCompletionRecovery?.turnUserMessageId
    : undefined;
}

/**
 * A provider can complete a turn without output, which fails it, and its
 * late output recovers it. Either can follow the turn's canonical end, so
 * the end it recorded follows the runtime.
 */
function reclassifyEmptyCompletionEnd(
  ends: TurnEnds | undefined,
  previous: ChatRuntimeState | undefined,
  next: ChatRuntimeState,
  turnUserMessageId: string | undefined,
): TurnEnds | undefined {
  const emptied = emptyCompletionTurn(next);
  const recovered =
    emptied === undefined &&
    next.status === 'completed' &&
    turnUserMessageId !== undefined &&
    emptyCompletionTurn(previous) === turnUserMessageId
      ? turnUserMessageId
      : undefined;
  const id = emptied ?? recovered;
  if (
    id === undefined ||
    !ends ||
    recordedTurnEnd(ends, id) !== (emptied ? 'completed' : 'failed')
  )
    return ends;
  return withTurnEnd(
    ends,
    id,
    emptied ? 'failed' : 'completed',
    ends[id].endedAt,
  );
}

/** Whether a provider runtime patch only advances a recent activity time. */
function isRecentActivityOnlyRuntime(
  current: ChatRuntimeState | undefined,
  next: ChatRuntimeState,
  now: number,
): boolean {
  if (!current) return false;
  const { lastActivityAt: currentActivityAt, ...currentRest } = current;
  const { lastActivityAt: _nextActivityAt, ...nextRest } = next;
  void _nextActivityAt;
  return (
    isSamePersistedValue(currentRest, nextRest) &&
    now - (currentActivityAt ?? 0) < PROVIDER_ACTIVITY_PERSIST_INTERVAL_MS
  );
}

function hasVisibleTurnOutput(
  messages: PersistedChatMessage[],
  turnUserMessageId: string,
  turnDiff: NonNullable<PersistedChatTab['turnDiffs']>[string] | undefined,
): boolean {
  const userIndex = messages.findIndex(
    (message) => message.id === turnUserMessageId && message.role === 'user',
  );
  if (userIndex < 0) return true;
  if (turnDiff && turnDiff.files.length > 0) return true;

  return messages.slice(userIndex + 1).some((message) => {
    if (message.role !== 'user' && (message.attachmentPaths?.length ?? 0) > 0) {
      return true;
    }
    return message.blocks.some((block) => {
      switch (block.type) {
        case 'text':
        case 'thinking':
          return message.role !== 'user' && block.text.trim().length > 0;
        case 'tool_result':
        case 'codex_agent_call':
          return true;
        case 'file_references':
          return message.role !== 'user' && block.references.length > 0;
        case 'image':
          return (
            message.role !== 'user' &&
            (block.path.length > 0 || Boolean(block.dataUrl))
          );
        default:
          return false;
      }
    });
  });
}

/**
 * Whether the input that opened a turn may end it without a reply (CAN-10314):
 * a notice another Canopy chat or Bot sent, or a fired watcher. No person
 * waits on that turn in this chat, so an empty end is the agent having
 * nothing to add. The host-recorded origin decides, never the message text,
 * and the opening message decides for the whole turn, steers included.
 *
 * A person's own prompt, an external MCP agent's or a managed delegate's
 * (both stored as the person's own), a resume, a hook's prompt (a task the
 * person wrote ahead), and a workflow or automation send, whose
 * wait-for-reply needs the answer, still count an empty end as a missing
 * reply. A sender kind added later stays flagged until listed here.
 *
 * The trade-off: a provider that wrongly returns nothing for a background
 * turn also reads as a quiet end, and the chat offers no retry for it. The
 * input stays in the transcript, and a sending chat reads that no reply came.
 */
function turnInputAllowsNoReply(
  messages: PersistedChatMessage[],
  turnUserMessageId: string,
): boolean {
  const message = messages.find(
    (candidate) =>
      candidate.id === turnUserMessageId && candidate.role === 'user',
  );
  if (!message || message.autoResume !== undefined) return false;
  // The trusted prompt event carries a watcher delivery's marker but no source.
  if (message.watcherFired !== undefined) return true;
  switch (message.userMessageSource) {
    case 'watcher':
      return true;
    case 'agent':
      switch (chatAgentSent(message.agentSent)?.sender.kind) {
        case 'project':
        case 'bot':
        case 'cloud_chat':
          return true;
        default:
          return false;
      }
    default:
      return false;
  }
}

function countTurns(tab: PersistedChatTab): number {
  if (tab.transcript?.userMessageCount !== undefined)
    return tab.transcript.userMessageCount;
  return tab.messages.filter((message) => message.role === 'user').length;
}
type ThreadEventRead = (data: unknown, threadId?: string) => boolean;

/**
 * Main's chat-turn-audit reads and prompt-accepted event type, unchanged.
 * Every read must stay pure: the runtime helpers may call each one any
 * number of times while they reduce one event.
 */
export interface ProviderEventAuditPort {
  readonly CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE: 'canopy_user_prompt_accepted';
  readonly isClaudeChildFrame: (data: unknown) => boolean;
  readonly isCodexSubagentFollowupEvent: ThreadEventRead;
  readonly isCodexSubagentTerminalEvent: ThreadEventRead;
  readonly isPlanHandoffResult: (eventData: Record<string, unknown>) => boolean;
  readonly isRootAgentContinuationEvent: (data: unknown) => boolean;
  readonly isRootTerminalChatEventData: ThreadEventRead;
  readonly isSetAutoArchiveRequestedEventData: (value: unknown) => boolean;
  readonly isUserAbortResult: (eventData: Record<string, unknown>) => boolean;
}

/** The provider runtime helpers main reads through one audit port. */
export interface ProviderEventRuntime {
  readonly runtimeForEvent: (
    current: ChatRuntimeState | undefined,
    data: unknown,
    now: number,
    turnUserMessageId?: string,
    codexRootThreadId?: string,
    turnHasVisibleOutput?: boolean,
    turnAllowsNoReply?: boolean,
  ) => ChatRuntimeState;
  readonly canFollowSettledProviderTurn: (
    data: Record<string, unknown>,
    turnUserMessageId?: string,
    activeTurnUserMessageId?: string,
    codexRootThreadId?: string,
    followsRevivalInit?: boolean,
  ) => boolean;
}

/** The provider runtime helpers over one audit port. */
export function createProviderEventRuntime({
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  isClaudeChildFrame,
  isCodexSubagentFollowupEvent,
  isCodexSubagentTerminalEvent,
  isPlanHandoffResult,
  isRootAgentContinuationEvent,
  isRootTerminalChatEventData,
  isSetAutoArchiveRequestedEventData,
  isUserAbortResult,
}: ProviderEventAuditPort): ProviderEventRuntime {
  /**
   * The runtime after one provider event. A chat's automatic retry state
   * (CAN-7735) is written only by the retry service, so every runtime this
   * builds keeps the stored value.
   */
  function runtimeForEvent(
    current: ChatRuntimeState | undefined,
    data: unknown,
    now: number,
    turnUserMessageId?: string,
    codexRootThreadId?: string,
    turnHasVisibleOutput?: boolean,
    turnAllowsNoReply?: boolean,
  ): ChatRuntimeState {
    const next = reduceRuntimeForEvent(
      current,
      data,
      now,
      turnUserMessageId,
      codexRootThreadId,
      turnHasVisibleOutput,
      turnAllowsNoReply,
    );
    const transientRetry = current?.transientRetry;
    return transientRetry && next.transientRetry === undefined
      ? { ...next, transientRetry }
      : next;
  }

  function reduceRuntimeForEvent(
    current: ChatRuntimeState | undefined,
    data: unknown,
    now: number,
    turnUserMessageId?: string,
    codexRootThreadId?: string,
    turnHasVisibleOutput?: boolean,
    turnAllowsNoReply?: boolean,
  ): ChatRuntimeState {
    const base: ChatRuntimeState = current ?? {
      status: 'idle',
      queuedMessageIds: [],
    };
    if (!isRecord(data)) return { ...base, lastActivityAt: now };
    const eventTurnUserMessageId =
      typeof data.canopy_turn_user_message_id === 'string'
        ? data.canopy_turn_user_message_id
        : undefined;
    const effectiveTurnUserMessageId =
      turnUserMessageId ?? eventTurnUserMessageId;
    const activeTurn =
      base.activeTurn ??
      (effectiveTurnUserMessageId
        ? { userMessageId: effectiveTurnUserMessageId, startedAt: now }
        : undefined);
    const settledTurnRevival =
      ['completed', 'failed', 'cancelled', 'interrupted'].includes(
        base.status,
      ) && isSettledProviderTurnRevival(data, turnUserMessageId);
    if (
      ['completed', 'failed', 'cancelled', 'interrupted'].includes(
        base.status,
      ) &&
      isClaudeChildFrame(data)
    ) {
      return base;
    }
    const buildEmptyCompletionRuntime = (): ChatRuntimeState | null => {
      if (!effectiveTurnUserMessageId || turnHasVisibleOutput !== false) {
        return null;
      }
      // The Claude CLI ran this command itself and never called the model, so
      // no output is missing: `/clear` prints nothing (CAN-6416).
      if (data.type === 'result' && typeof data.local_command === 'string') {
        return null;
      }
      if (turnAllowsNoReply === true) return null;
      const sessionId =
        typeof data.session_id === 'string'
          ? data.session_id
          : activeTurn?.sessionId;
      return {
        status: 'failed',
        activeTurn: {
          ...(activeTurn ?? {
            userMessageId: effectiveTurnUserMessageId,
            startedAt: now,
          }),
          ...(sessionId ? { sessionId } : {}),
        },
        queuedMessageIds: base.queuedMessageIds,
        ...(base.queuedMessages ? { queuedMessages: base.queuedMessages } : {}),
        lastActivityAt: now,
        error: {
          code: 'empty_completion',
          message:
            'The provider completed this turn without returning any output.',
          retryable: true,
          occurredAt: new Date(now).toISOString(),
        },
        emptyCompletionRecovery: {
          turnUserMessageId: effectiveTurnUserMessageId,
          detectedAt: now,
          automaticRetryAllowed: false,
        },
      };
    };
    const recoversEmptyCompletion =
      base.error?.code === 'empty_completion' &&
      base.emptyCompletionRecovery?.turnUserMessageId ===
        effectiveTurnUserMessageId &&
      !settledTurnRevival &&
      turnHasVisibleOutput === true;
    if (
      recoversEmptyCompletion &&
      !isRootTerminalChatEventData(data, codexRootThreadId)
    ) {
      return {
        status: 'completed',
        queuedMessageIds: base.queuedMessageIds,
        ...(base.queuedMessages ? { queuedMessages: base.queuedMessages } : {}),
        lastActivityAt: now,
      };
    }
    const retainsEmptyCompletion =
      base.error?.code === 'empty_completion' &&
      base.emptyCompletionRecovery?.turnUserMessageId ===
        effectiveTurnUserMessageId &&
      !settledTurnRevival &&
      turnHasVisibleOutput === false;
    if (
      retainsEmptyCompletion &&
      !isRootTerminalChatEventData(data, codexRootThreadId)
    ) {
      return { ...base, lastActivityAt: now };
    }
    if (data.type === 'codex' && isRecord(data.event)) {
      const eventType = data.event.type;
      const item = isRecord(data.event.item) ? data.event.item : undefined;
      if (
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(
          base.status,
        ) &&
        isCodexSubagentFollowupEvent(data, codexRootThreadId)
      ) {
        return { ...base, lastActivityAt: now };
      }
      if (
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(
          base.status,
        ) &&
        (eventType === 'item.started' ||
          eventType === 'item.updated' ||
          eventType === 'item.completed') &&
        item?.type === 'agent_message' &&
        item.delivery === 'async'
      ) {
        return { ...base, lastActivityAt: now };
      }
      if (eventType === 'turn.started') {
        return {
          ...base,
          status: 'streaming',
          ...(activeTurn ? { activeTurn } : {}),
          lastActivityAt: now,
        };
      }
      if (
        eventType === 'turn.completed' &&
        !isCodexSubagentTerminalEvent(data, codexRootThreadId)
      ) {
        // A stop can tear the session down before its terminal result, so the
        // interrupted completion itself must settle the turn as cancelled.
        if (data.event.status === 'interrupted') {
          return {
            status: 'cancelled',
            queuedMessageIds: base.queuedMessageIds,
            ...(base.queuedMessages
              ? { queuedMessages: base.queuedMessages }
              : {}),
            lastActivityAt: now,
          };
        }
        return (
          buildEmptyCompletionRuntime() ?? {
            status: 'completed',
            queuedMessageIds: base.queuedMessageIds,
            ...(base.queuedMessages
              ? { queuedMessages: base.queuedMessages }
              : {}),
            lastActivityAt: now,
          }
        );
      }
      if (
        (eventType === 'turn.failed' || eventType === 'error') &&
        !isCodexSubagentTerminalEvent(data, codexRootThreadId)
      ) {
        return {
          status: 'failed',
          queuedMessageIds: base.queuedMessageIds,
          ...(base.queuedMessages
            ? { queuedMessages: base.queuedMessages }
            : {}),
          lastActivityAt: now,
          error: {
            code: 'provider_error',
            message:
              typeof data.event.message === 'string'
                ? data.event.message
                : isRecord(data.event.error) &&
                    typeof data.event.error.message === 'string'
                  ? data.event.error.message
                  : 'Codex turn failed',
            retryable: true,
            occurredAt: new Date(now).toISOString(),
          },
        };
      }
      return {
        ...base,
        status: 'streaming',
        ...(activeTurn ? { activeTurn } : {}),
        lastActivityAt: now,
      };
    }
    if (isRootTerminalChatEventData(data, codexRootThreadId)) {
      // A plan handed to review ends its turn by an abort, which may leave no
      // visible output; the turn still did its work.
      const planHandoff = isPlanHandoffResult(data);
      const cancelled =
        !planHandoff &&
        (isUserAbortResult(data) ||
          (data.type === 'result' &&
            typeof data.result === 'string' &&
            /^(?:(?:turn )?cancel(?:l)?ed|interrupted by user|aborted by user|session aborted|session ended)$/i.test(
              data.result.trim(),
            )));
      const failed =
        !planHandoff &&
        !cancelled &&
        (data.type === 'error' ||
          (data.type === 'result' && data.is_error === true));
      if (!planHandoff && !cancelled && !failed) {
        const emptyCompletionRuntime = buildEmptyCompletionRuntime();
        if (emptyCompletionRuntime) return emptyCompletionRuntime;
      }
      return {
        status: cancelled ? 'cancelled' : failed ? 'failed' : 'completed',
        queuedMessageIds: base.queuedMessageIds,
        ...(base.queuedMessages ? { queuedMessages: base.queuedMessages } : {}),
        lastActivityAt: now,
        ...(failed
          ? {
              error: {
                code: 'provider_error' as const,
                message:
                  typeof data.error === 'string'
                    ? data.error
                    : data.type === 'result'
                      ? claudeResultErrorMessage(data)
                      : 'Provider turn failed',
                retryable: true,
                occurredAt: new Date(now).toISOString(),
              },
            }
          : {}),
      };
    }
    if (data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE) {
      // Every dispatch commits its prompt (`starting`) before the host records
      // acceptance, so a turn that is already completed, failed or cancelled
      // here ended while its prompt was being handed over: the provider failed
      // to start (an MCP proxy port held by another instance, a spawn or
      // authentication failure) or Stop won the race. Acceptance is host
      // bookkeeping, not provider activity, and must not reopen that turn as a
      // live one nothing will ever settle. An `interrupted` turn (restart
      // recovery) can still be redispatched under its original prompt.
      if (['completed', 'failed', 'cancelled'].includes(base.status)) {
        return { ...base, lastActivityAt: now };
      }
      return {
        ...base,
        status: 'streaming',
        ...(activeTurn ? { activeTurn } : {}),
        lastActivityAt: now,
      };
    }
    if (data.type === 'canopy_user_prompt') {
      const committedPromptQueueIds = new Set(
        (base.queuedMessages ?? [])
          .filter(
            (message) =>
              message.request.userMessageId === effectiveTurnUserMessageId,
          )
          .map(({ id }) => id),
      );
      const queuedMessageIds = base.queuedMessageIds.filter(
        (id) => !committedPromptQueueIds.has(id),
      );
      const queuedMessages = (base.queuedMessages ?? []).filter(
        (message) =>
          message.request.userMessageId !== effectiveTurnUserMessageId,
      );
      const promptTurn =
        turnUserMessageId &&
        base.activeTurn?.userMessageId !== turnUserMessageId
          ? { userMessageId: turnUserMessageId, startedAt: now }
          : activeTurn;
      const sessionId =
        typeof data.session_id === 'string'
          ? data.session_id
          : promptTurn?.sessionId;
      return {
        status: 'starting',
        queuedMessageIds,
        ...(base.queuedMessages ? { queuedMessages } : {}),
        ...(base.steeringCapabilities
          ? { steeringCapabilities: base.steeringCapabilities }
          : {}),
        ...(promptTurn
          ? {
              activeTurn: {
                ...promptTurn,
                ...(sessionId ? { sessionId } : {}),
              },
            }
          : {}),
        lastActivityAt: now,
      };
    }
    if (
      canFollowSettledProviderTurn(
        data,
        turnUserMessageId,
        base.activeTurn?.userMessageId,
        codexRootThreadId,
      ) ||
      (['completed', 'failed', 'cancelled', 'interrupted'].includes(
        base.status,
      ) &&
        !settledTurnRevival)
    ) {
      return { ...base, lastActivityAt: now };
    }
    const sessionId =
      typeof data.session_id === 'string'
        ? data.session_id
        : activeTurn?.sessionId;
    const {
      error: _settledError,
      emptyCompletionRecovery: _emptyCompletionRecovery,
      ...activeBase
    } = base;
    void _settledError;
    void _emptyCompletionRecovery;
    return {
      ...activeBase,
      status: 'streaming',
      ...(activeTurn
        ? { activeTurn: { ...activeTurn, ...(sessionId ? { sessionId } : {}) } }
        : {}),
      lastActivityAt: now,
    };
  }

  function canFollowSettledProviderTurn(
    data: Record<string, unknown>,
    turnUserMessageId?: string,
    activeTurnUserMessageId?: string,
    codexRootThreadId?: string,
    followsRevivalInit = true,
  ): boolean {
    return (
      data.type === 'canopy_delegation' ||
      data.type === CHILD_TOOLS_ENDED_EVENT_TYPE ||
      data.type === 'turn_diff' ||
      data.type === 'claude_terminal_transcript_sync' ||
      data.type === 'org_memory_used' ||
      data.type === 'canopy_org_memory_used' ||
      isClaudeChildFrame(data) ||
      isCodexSubagentFollowupEvent(data, codexRootThreadId) ||
      (followsRevivalInit &&
        data.type === 'system' &&
        data.subtype === 'init' &&
        data.canopy_turn_revival === true &&
        (typeof data.canopy_turn_user_message_id !== 'string' ||
          (data.canopy_turn_user_message_id === turnUserMessageId &&
            (activeTurnUserMessageId === undefined ||
              data.canopy_turn_user_message_id ===
                activeTurnUserMessageId)))) ||
      isSetAutoArchiveRequestedEventData(data)
    );
  }

  function isSettledProviderTurnRevival(
    data: Record<string, unknown>,
    turnUserMessageId?: string,
  ): boolean {
    if (isClaudeChildFrame(data)) return false;
    const eventTurnUserMessageId =
      typeof data.canopy_turn_user_message_id === 'string'
        ? data.canopy_turn_user_message_id
        : undefined;
    return (
      (data.canopy_turn_revival === true &&
        (eventTurnUserMessageId === undefined ||
          turnUserMessageId === undefined ||
          eventTurnUserMessageId === turnUserMessageId)) ||
      (eventTurnUserMessageId === undefined &&
        isRootAgentContinuationEvent(data))
    );
  }
  return { runtimeForEvent, canFollowSettledProviderTurn };
}

export {
  countTurns,
  emptyCompletionTurn,
  hasPlaceholderChatTitle,
  hasVisibleTurnOutput,
  initialChatTitle,
  isRecentActivityOnlyRuntime,
  reclassifyEmptyCompletionEnd,
  retiresSupersededPlanExit,
  settleTurnEnds,
  terminalTranscriptTitle,
  turnInputAllowsNoReply,
  UNFINISHED_RUNTIME_STATUSES,
};
