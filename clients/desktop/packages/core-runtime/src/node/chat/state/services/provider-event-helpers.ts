/**
 * Pure helpers of the provider-event reducer, lifted verbatim from main's
 * chat-state-service.ts (CAN-9199 I1a). Main imports them back; the daemon
 * frame writer will share them.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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
import { isRecord } from '../../../type-guards';
import {
  SHOW_VISUAL_TOOL_KEY,
  type VisualToolIdentityResolver,
} from '../../storage/chat-visual-contracts';
import { isPersistedChatMessage } from '../../storage/persisted-chat-message-validation';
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
