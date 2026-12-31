import {
  readAntigravityVerification,
  readSessionResumeFailure,
} from '@canopy/protocol/session-recovery';
import type { AgentArtifactReceiptV1 } from '@canopy/protocol/agent-artifacts';
import {
  extractCanonicalAgentArtifacts,
  MAX_AGENT_ARTIFACT_METADATA_BYTES,
} from '@canopy/protocol/agent-artifacts';
import { isAgentDelegationTranscript } from '@canopy/protocol/delegation';
import {
  CLAUDE_CONNECTOR_AVAILABILITY_EVENT,
  readRemoteControlChatPartVisual,
  readRemoteControlToolOccurrence,
  readRemoteControlToolOutputLocator,
  type RemoteControlChatVisualReference,
} from '@canopy/protocol/remote-control/shell';
import {
  GATEWAY_TURN_FAILED_EVENT_TYPE,
  isClaudeAiCreditsFallbackErrorCode,
  parseCanopyProxyError,
} from '@canopy/protocol/llm-gateway';
import {
  CANOPY_MODEL_ACCESS_FAILURE_FIELD,
  readCodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
  RemoteControlChatToolFamily,
} from '@canopy/protocol/remote-control/shell';
import {
  CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE,
  CANOPY_CLAUDE_MODS_SKIPPED_EVENT_TYPE,
  CANOPY_SESSION_RESTART_EVENT_TYPE,
  type PersistedChatMessage,
} from '../types';
import {
  applyClaudeTranscriptEvent,
  createEmptyTranscriptReducerState,
} from '../lib/transcript-parser';
import { delegationTranscriptMessages } from '../lib/delegation-transcript';
import {
  codexMcpToolName,
  previewCodexMcpToolResult,
} from '../lib/codex-mcp-tool-results';
import { previewCodexDynamicToolContent } from '../lib/codex-dynamic-tool-results';
import { stripMemoryCitationTags } from '../lib/memory-citation';
import { applyAssistantPatches } from '../lib/assistant-snapshot';
import { redactToolCallInput } from '../lib/tool-call-input-redaction';
import { isProviderUsageLimitFrame } from './provider-usage-limit';
import {
  REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
  REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS,
  deriveRuntimeChatMessageId,
  isRecord,
  summarizeUnknown,
  truncateText,
  truncateToolInput,
  type ToolFamilyResolver,
} from './persisted-chat-projection';
import { persistedMessageToRemoteControlWireMessage } from './remote-control-wire-message';

function toolFamilyField(
  toolFamilyFor: ToolFamilyResolver | undefined,
  toolName: string,
): { toolFamily?: RemoteControlChatToolFamily } {
  return toolFamilyFor ? { toolFamily: toolFamilyFor(toolName) } : {};
}

function runtimeReceiptMetadata(
  output: string,
  isError: boolean,
  toolName?: string,
  budget = { remaining: MAX_AGENT_ARTIFACT_METADATA_BYTES },
): { agentArtifacts?: AgentArtifactReceiptV1[] } {
  if (isError) return {};
  const receipts = extractCanonicalAgentArtifacts(output, toolName);
  if (!receipts.length) return {};
  const bytes = new TextEncoder().encode(JSON.stringify(receipts)).byteLength;
  if (bytes > budget.remaining) return {};
  budget.remaining -= bytes;
  return { agentArtifacts: receipts };
}

function readString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === 'string' ? field : undefined;
}

const NON_MESSAGE_RUNTIME_CHAT_EVENT_TYPES = new Set([
  GATEWAY_TURN_FAILED_EVENT_TYPE,
  CLAUDE_CONNECTOR_AVAILABILITY_EVENT,
  'canopy_ai_credits_routing',
  'canopy_archive_chat_requested',
  'canopy_assistant_patch',
  'canopy_cursor_usage',
  'canopy_opencode_usage',
  'canopy_turn_usage',
  'canopy_set_auto_archive_requested',
  'canopy_usage_limit_reached',
  'canopy_user_prompt',
  'claude_terminal_transcript_sync',
  'phase',
  'system',
  'thread.started',
  'turn_diff',
  'turn.started',
]);

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!isRecord(block)) return '';
      if (typeof block.text === 'string') return block.text;
      if (typeof block.content === 'string') return block.content;
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    return summarizeUnknown(content, REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS);
  }
  return content
    .map((entry) => {
      if (isRecord(entry) && typeof entry.text === 'string') return entry.text;
      return summarizeUnknown(entry, REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS);
    })
    .filter(Boolean)
    .join('\n');
}

const USER_ABORT_TERMINAL_REASONS = ['aborted_streaming', 'aborted_tools'];

function runtimeStatus(
  data: Record<string, unknown>,
): RemoteControlChatMessage['status'] {
  const type = readString(data, 'type');
  const terminalReason = readString(data, 'terminal_reason');
  if (
    type === 'result' &&
    terminalReason !== undefined &&
    USER_ABORT_TERMINAL_REASONS.includes(terminalReason)
  ) {
    return 'cancelled';
  }
  if (type === 'error' || data.is_error === true || type === 'turn.failed') {
    return 'failed';
  }
  if (type === 'cancelled' || type === 'turn.cancelled') return 'cancelled';
  return 'complete';
}

function runtimeMessageId(
  data: Record<string, unknown>,
  parts: RemoteControlChatPart[],
  fallbackMessageId: string | undefined,
): string | undefined {
  const toolResult = parts.find((part) => part.kind === 'tool_result');
  const toolUseId = toolResult
    ? readString(toolResult.data, 'toolUseId')
    : undefined;
  return deriveRuntimeChatMessageId(data, toolUseId) ?? fallbackMessageId;
}

function runtimeText(data: Record<string, unknown>): string {
  const direct =
    readString(data, 'text') ??
    readString(data, 'delta') ??
    readString(data, 'result') ??
    readString(data, 'message');
  const message = data.message;
  const raw =
    direct ||
    (isRecord(message)
      ? textFromContent(message.content)
      : textFromContent(data.content)) ||
    readString(data, 'error') ||
    '';
  const visible =
    runtimeStatus(data) === 'complete' ? stripMemoryCitationTags(raw) : raw;
  return truncateText(visible, REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS);
}

export interface RuntimeToolAdmission {
  readonly revision: number;
  readonly tools: readonly {
    readonly sourceToken: string;
    readonly occurrenceId: string;
    readonly revision?: number;
    readonly result?: {
      readonly rowId: string;
      readonly blockOrdinal: number;
      readonly needsRead: boolean;
    };
  }[];
}

function stampRuntimeToolPart(
  part: RemoteControlChatPart,
  token: string,
  admission: RuntimeToolAdmission | undefined,
): RemoteControlChatPart {
  const mapping = admission?.tools.find((tool) => tool.sourceToken === token);
  if (!mapping || !admission) return part;
  const occurrence = readRemoteControlToolOccurrence({
    id: mapping.occurrenceId,
    revision: mapping.revision ?? admission.revision,
  });
  if (!occurrence) return part;
  const outputLocator =
    mapping.result?.needsRead === true
      ? readRemoteControlToolOutputLocator({
          messageId: mapping.result.rowId,
          blockOrdinal: mapping.result.blockOrdinal,
          field: 'output',
        })
      : undefined;
  return {
    ...part,
    occurrence,
    ...(outputLocator && part.kind === 'tool_result' ? { outputLocator } : {}),
    ...(outputLocator &&
    part.kind === 'tool_use' &&
    isRecord(part.data) &&
    isRecord(part.data.result)
      ? {
          data: {
            ...part.data,
            result: { ...part.data.result, outputLocator },
          },
        }
      : {}),
  };
}

export const CANOPY_TOOL_VISUALS_FIELD = 'canopy_tool_visuals';

export interface RuntimeToolVisual {
  readonly sourceToken: string;
  readonly messageId: string;
  readonly visual: RemoteControlChatVisualReference;
}

function runtimeToolVisual(
  data: Record<string, unknown>,
  token: string,
): { messageId: string; visual: RemoteControlChatVisualReference } | undefined {
  const entries = data[CANOPY_TOOL_VISUALS_FIELD];
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (!isRecord(entry) || entry.sourceToken !== token) continue;
    const messageId = readString(entry, 'messageId');
    const visual = readRemoteControlChatPartVisual({
      kind: 'tool_result',
      data: { visual: entry.visual },
    });
    return messageId && visual ? { messageId, visual } : undefined;
  }
  return undefined;
}

function withRuntimeToolVisual(
  part: RemoteControlChatPart,
  data: Record<string, unknown>,
  token: string,
): RemoteControlChatPart {
  if (part.kind !== 'tool_result' || !isRecord(part.data)) return part;
  const committed = runtimeToolVisual(data, token);
  return committed ? { ...part, data: { ...part.data, ...committed } } : part;
}

function withPatchedToolVisuals(
  message: PersistedChatMessage,
  data: Record<string, unknown>,
): PersistedChatMessage {
  if (!Array.isArray(data[CANOPY_TOOL_VISUALS_FIELD])) return message;
  return {
    ...message,
    blocks: message.blocks.map((block, index) => {
      if (block.type !== 'tool_result') return block;
      const committed = runtimeToolVisual(data, String(index));
      return committed?.messageId === message.id
        ? { ...block, visualRef: committed.visual }
        : block;
    }),
  };
}

function runtimeParts(
  data: Record<string, unknown>,
  toolFamilyFor: ToolFamilyResolver | undefined,
  admission?: RuntimeToolAdmission,
): RemoteControlChatPart[] {
  const receiptBudget = { remaining: MAX_AGENT_ARTIFACT_METADATA_BYTES };
  const message = isRecord(data.message) ? data.message : null;
  const content = Array.isArray(message?.content)
    ? message.content
    : Array.isArray(data.content)
      ? data.content
      : [];
  const parts: RemoteControlChatPart[] = [];

  for (let index = 0; index < content.length; index += 1) {
    const block: unknown = content[index];
    if (!isRecord(block)) continue;
    if (block.type === 'thinking') {
      parts.push({
        kind: 'thinking',
        data: {
          text: truncateText(
            stripMemoryCitationTags(
              readString(block, 'thinking') ?? readString(block, 'text') ?? '',
            ),
            REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
          ),
        },
      });
      continue;
    }
    if (block.type === 'tool_use') {
      const input =
        typeof block.input === 'string'
          ? block.input
          : isRecord(block.input)
            ? JSON.stringify(block.input)
            : summarizeUnknown(
                block.input ?? {},
                REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
              );
      const toolName = readString(block, 'name') ?? 'unknown';
      parts.push(
        stampRuntimeToolPart(
          {
            kind: 'tool_use',
            ...toolFamilyField(toolFamilyFor, toolName),
            data: {
              toolUseId: readString(block, 'id') ?? '',
              toolName,
              input: truncateToolInput(
                redactToolCallInput(input),
                REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
              ),
            },
          },
          String(index),
          admission,
        ),
      );
      continue;
    }
    if (block.type === 'tool_result') {
      const toolUseId = readString(block, 'tool_use_id') ?? '';
      const pairedToolUse: unknown = content.find(
        (candidate): candidate is Record<string, unknown> =>
          isRecord(candidate) &&
          candidate.type === 'tool_use' &&
          readString(candidate, 'id') === toolUseId,
      );
      const pairedToolName = isRecord(pairedToolUse)
        ? readString(pairedToolUse, 'name')
        : undefined;
      parts.push(
        stampRuntimeToolPart(
          withRuntimeToolVisual(
            {
              kind: 'tool_result',
              data: {
                toolUseId,
                ...runtimeReceiptMetadata(
                  toolResultText(block.content),
                  block.is_error === true,
                  pairedToolName,
                  receiptBudget,
                ),
                output: truncateText(
                  toolResultText(block.content),
                  REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
                ),
                isError: block.is_error === true,
              },
            },
            data,
            String(index),
          ),
          String(index),
          admission,
        ),
      );
    }
  }

  return parts.filter((part) => {
    if (part.kind !== 'thinking') return true;
    const partData = isRecord(part.data) ? part.data : {};
    return typeof partData.text === 'string' && partData.text.length > 0;
  });
}

function runtimeCodexMessage(input: {
  chatId: string;
  data: Record<string, unknown>;
  toolFamilyFor: ToolFamilyResolver | undefined;
  fallbackMessageId?: string;
}): RemoteControlChatMessage | null {
  const event = isRecord(input.data.event) ? input.data.event : null;
  if (!event) return null;

  const eventType = readString(event, 'type');
  if (eventType === 'error' || eventType === 'turn.failed') {
    const text =
      readString(event, 'message') ?? readString(event.error, 'message') ?? '';
    const refusal = parseCanopyProxyError(text);
    if (!refusal) return null;
    const executionId =
      readString(input.data, 'canopy_execution_turn_id') ??
      readString(event, 'turn_id') ??
      readString(input.data, 'canopy_turn_user_message_id');
    const messageId = executionId
      ? `${input.chatId}:${executionId}:proxy-refusal`
      : input.fallbackMessageId;
    if (!messageId) return null;
    const now = Date.now();
    return {
      messageId,
      chatId: input.chatId,
      role: 'assistant',
      status: 'failed',
      text: truncateText(text, REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS),
      errorCode: refusal.code,
      createdAtMs: now,
      updatedAtMs: now,
    };
  }
  const item = isRecord(event.item) ? event.item : null;
  if (
    !item ||
    (eventType !== 'item.started' &&
      eventType !== 'item.updated' &&
      eventType !== 'item.completed')
  )
    return null;

  const itemId = readString(item, 'id');
  const itemType = readString(item, 'type');
  if (!itemId || !itemType) return null;

  const now = Date.now();
  if (itemType === 'dynamic_tool_call' || itemType === 'mcp_tool_call') {
    const toolUseId = `codex-${itemId}`;
    const status = readString(item, 'status') ?? '';
    const dynamic = itemType === 'dynamic_tool_call';
    const toolName = dynamic
      ? (readString(item, 'tool') ?? 'unknown')
      : codexMcpToolName(
          readString(item, 'server') ?? '',
          readString(item, 'tool') ?? '',
        );
    const completed =
      eventType === 'item.completed' ||
      status === 'completed' ||
      status === 'failed';
    const parts: RemoteControlChatPart[] = [
      {
        kind: 'tool_use',
        ...toolFamilyField(input.toolFamilyFor, toolName),
        data: {
          toolUseId,
          toolName,
          input: truncateText(
            redactToolCallInput(JSON.stringify(item.arguments ?? {})),
            REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
          ),
        },
      },
    ];
    if (completed) {
      const result = dynamic
        ? {
            output: previewCodexDynamicToolContent({
              contentItems: item.content_items,
              success: typeof item.success === 'boolean' ? item.success : null,
            }),
            isError: item.success === false || status === 'failed',
          }
        : previewCodexMcpToolResult({
            status,
            result: item.result,
            error: item.error,
          });
      parts.push({
        kind: 'tool_result',
        data: {
          toolUseId,
          ...runtimeReceiptMetadata(result.output, result.isError, toolName),
          output: truncateText(
            result.output,
            REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
          ),
          isError: result.isError,
        },
      });
    }
    return {
      messageId: toolUseId,
      chatId: input.chatId,
      role: 'system',
      status: completed ? 'complete' : 'streaming',
      text: '',
      parts,
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  if (
    eventType !== 'item.completed' &&
    !(
      eventType === 'item.updated' &&
      (itemType === 'agent_message' || itemType === 'reasoning')
    )
  )
    return null;
  if (itemType === 'reasoning') {
    const text =
      readString(item, 'text') ?? readString(item, 'summary_text') ?? '';
    if (!text.trim()) return null;
    return {
      messageId: `codex-${itemId}`,
      chatId: input.chatId,
      role: 'assistant',
      status: 'complete',
      text: '',
      parts: [
        {
          kind: 'thinking',
          data: {
            text: truncateText(
              stripMemoryCitationTags(text),
              REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
            ),
          },
        },
      ],
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  if (itemType === 'agent_message' || itemType === 'plan') {
    const text = readString(item, 'text') ?? '';
    if (!text.trim()) return null;
    return {
      messageId: `codex-${itemId}`,
      chatId: input.chatId,
      role: 'assistant',
      status: 'complete',
      text: truncateText(
        stripMemoryCitationTags(text),
        REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS,
      ),
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  if (itemType === 'command_execution') {
    const status = readString(item, 'status') ?? '';
    const exitCode =
      typeof item.exit_code === 'number' ? item.exit_code : undefined;
    const output = readString(item, 'aggregated_output') ?? '';
    const toolName = 'command';
    const toolUseId = `codex-${itemId}`;
    return {
      messageId: toolUseId,
      chatId: input.chatId,
      role: 'assistant',
      status: 'complete',
      text: '',
      parts: [
        {
          kind: 'tool_use',
          ...toolFamilyField(input.toolFamilyFor, toolName),
          data: {
            toolUseId,
            toolName,
            input: truncateText(
              redactToolCallInput(readString(item, 'command') ?? ''),
              REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
            ),
          },
        },
        {
          kind: 'tool_result',
          data: {
            toolUseId,
            ...runtimeReceiptMetadata(
              output,
              status === 'failed' || (exitCode !== undefined && exitCode !== 0),
              toolName,
            ),
            output: truncateText(
              output.length > 0
                ? output
                : status === 'completed'
                  ? 'Done'
                  : status,
              REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
            ),
            isError:
              status === 'failed' || (exitCode !== undefined && exitCode !== 0),
          },
        },
      ],
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  return null;
}

export interface RuntimeChatProjectionInput {
  scope: 'worktree' | 'standalone' | 'app_advisor';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chatId: string;
  data: unknown;
  fallbackMessageId?: string;
  admission?: RuntimeToolAdmission;
  toolFamilyFor?: ToolFamilyResolver;
}

export function runtimeChatEventToRemoteControlMessage(
  input: RuntimeChatProjectionInput,
): RemoteControlChatMessage | null {
  if (!isRecord(input.data)) return null;
  const admission = input.scope === 'worktree' ? input.admission : undefined;
  if (isProviderUsageLimitFrame(input.data)) return null;
  const type = readString(input.data, 'type');
  const displayErrorCode = input.data.canopy_display_error_code;
  if (type === 'result' && isClaudeAiCreditsFallbackErrorCode(displayErrorCode))
    return null;
  if (
    type === 'canopy_delegation' &&
    isAgentDelegationTranscript(input.data.delegation)
  ) {
    const messages = delegationTranscriptMessages(input.data.delegation);
    return persistedMessageToRemoteControlWireMessage(
      {
        ...input,
        message: messages[0],
        relatedMessages: messages,
        outputLocators: false,
      },
      input.toolFamilyFor,
    );
  }
  if (type === CANOPY_ACCOUNT_PROXY_SWITCH_EVENT_TYPE) {
    return runtimeAccountProxySwitchMessage({ ...input, data: input.data });
  }
  if (
    type === CANOPY_CLAUDE_MODS_SKIPPED_EVENT_TYPE ||
    type === CANOPY_SESSION_RESTART_EVENT_TYPE
  ) {
    return runtimeKeyedNoticeMessage({ ...input, data: input.data }, type);
  }
  if (type === 'codex') {
    const projected = runtimeCodexMessage({
      chatId: input.chatId,
      data: input.data,
      toolFamilyFor: input.toolFamilyFor,
      fallbackMessageId: input.fallbackMessageId,
    });
    if (!projected) return projected;
    const event = isRecord(input.data.event) ? input.data.event : undefined;
    const item = event && isRecord(event.item) ? event.item : undefined;
    const itemId = item ? readString(item, 'id') : undefined;
    if (!itemId) return projected;
    const data = input.data;
    return {
      ...projected,
      parts: projected.parts?.map((part) => {
        if (part.kind !== 'tool_use' && part.kind !== 'tool_result')
          return part;
        const token = `${itemId}:${part.kind === 'tool_use' ? 'call' : 'result'}`;
        const withVisual = withRuntimeToolVisual(part, data, token);
        return admission
          ? stampRuntimeToolPart(withVisual, token, admission)
          : withVisual;
      }),
    };
  }
  if (type && NON_MESSAGE_RUNTIME_CHAT_EVENT_TYPES.has(type)) {
    return null;
  }
  const parts = runtimeParts(input.data, input.toolFamilyFor, admission);
  const isToolResultEvent =
    type === 'user' &&
    parts.some(
      (part) => part.kind === 'tool_result' || part.kind === 'tool_use',
    );
  if (type === 'user' && !isToolResultEvent) return null;

  const text = isToolResultEvent ? '' : runtimeText(input.data);
  const status = runtimeStatus(input.data);
  const isTerminalTurnEvent =
    type === 'result' ||
    type === 'turn.completed' ||
    type === 'turn.cancelled' ||
    type === 'turn.failed';
  if (isTerminalTurnEvent && status !== 'failed') return null;

  const now = Date.now();
  const messageId =
    runtimeMessageId(input.data, parts, input.fallbackMessageId) ??
    `${input.chatId}:${type ?? 'event'}`;
  const modelAccessFailure =
    type === 'result'
      ? readCodexAccountModelAccessFailure(
          input.data[CANOPY_MODEL_ACCESS_FAILURE_FIELD],
        )
      : undefined;
  const projected: RemoteControlChatMessage = {
    messageId,
    chatId: input.chatId,
    role: 'assistant',
    status,
    text:
      isClaudeAiCreditsFallbackErrorCode(displayErrorCode) || modelAccessFailure
        ? ''
        : text,
    ...(isClaudeAiCreditsFallbackErrorCode(displayErrorCode)
      ? {
          parts: [
            { kind: 'text', data: { text, errorCode: displayErrorCode } },
          ],
        }
      : modelAccessFailure
        ? { parts: [{ kind: 'text', data: { text, modelAccessFailure } }] }
        : parts.length > 0
          ? { parts }
          : {}),
    createdAtMs: now,
    updatedAtMs: now,
  };
  if ((type === 'result' || type === 'error') && status === 'failed') {
    const providerErrorDetails = readString(
      input.data,
      'canopy_provider_error_details',
    );
    const sessionResumeFailure = readSessionResumeFailure(
      input.data.canopy_session_recovery,
    );
    const antigravityVerification = readAntigravityVerification(
      input.data.canopy_antigravity_verification,
    );
    if (
      providerErrorDetails ||
      sessionResumeFailure ||
      antigravityVerification
    ) {
      projected.text = '';
      projected.parts = [
        {
          kind: 'text',
          data: {
            text,
            ...(providerErrorDetails ? { providerErrorDetails } : {}),
            ...(sessionResumeFailure ? { sessionResumeFailure } : {}),
            ...(antigravityVerification ? { antigravityVerification } : {}),
          },
        },
      ];
    }
  }
  const refusedUserMessageId = input.data.canopy_turn_user_message_id;
  if (
    (type === 'canopy_ai_credits_no_billing_source' ||
      (type === 'error' && input.data.error_code === 'no_billing_source')) &&
    typeof refusedUserMessageId === 'string' &&
    typeof input.data.parent_tool_use_id !== 'string'
  ) {
    return {
      ...projected,
      status: 'failed',
      errorCode: 'no_billing_source',
      errorMessage: projected.text,
      parts: [
        ...(projected.parts ?? []),
        {
          kind: 'text',
          data: {
            text: '',
            composerRefusal: {
              code: 'no_billing_source',
              userMessageId: refusedUserMessageId,
            },
            errorText: projected.text,
          },
        },
      ],
    };
  }
  return projected;
}

function runtimeAccountProxySwitchMessage(input: {
  scope: 'worktree' | 'standalone' | 'app_advisor';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chatId: string;
  data: Record<string, unknown>;
  toolFamilyFor?: ToolFamilyResolver;
}): RemoteControlChatMessage | null {
  const now = Date.now();
  const [message] = applyClaudeTranscriptEvent(
    createEmptyTranscriptReducerState(),
    input.data,
    {
      now,
      createMessageId: (): string =>
        `${input.chatId}:account-proxy-switch:${now}`,
      childToolLiveness: { kind: 'unknown' },
    },
  ).messages;
  if (message === undefined) return null;
  return persistedMessageToRemoteControlWireMessage(
    { ...input, message },
    input.toolFamilyFor,
  );
}

function runtimeKeyedNoticeMessage(
  input: {
    scope: 'worktree' | 'standalone' | 'app_advisor';
    workspaceLocalId?: string;
    worktreeLocalId?: string;
    chatId: string;
    data: Record<string, unknown>;
    toolFamilyFor?: ToolFamilyResolver;
  },
  eventType: string,
): RemoteControlChatMessage | null {
  const now = Date.now();
  const sourceEventId = readString(input.data, 'sourceEventId');
  const [message] = applyClaudeTranscriptEvent(
    createEmptyTranscriptReducerState(),
    input.data,
    {
      now,
      createMessageId: (): string =>
        `${input.chatId}:${sourceEventId ?? `${eventType}:${now}`}`,
      childToolLiveness: { kind: 'unknown' },
    },
  ).messages;
  if (message === undefined) return null;
  return persistedMessageToRemoteControlWireMessage(
    { ...input, message },
    input.toolFamilyFor,
  );
}

export function isCursorAssistantPatchEvent(
  data: unknown,
): data is Record<string, unknown> {
  return (
    isRecord(data) &&
    data.type === 'canopy_assistant_patch' &&
    (data.provider === 'cursor' ||
      data.provider === 'copilot' ||
      data.provider === 'antigravity' ||
      data.provider === 'opencode')
  );
}

export interface CursorAssistantPatchProjector {
  apply(data: unknown): RemoteControlChatMessage | null;
}

export function createCursorAssistantPatchProjector(input: {
  scope: 'worktree' | 'standalone' | 'app_advisor';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chatId: string;
  toolFamilyFor?: ToolFamilyResolver;
}): CursorAssistantPatchProjector {
  const folded = new Map<string, PersistedChatMessage>();
  const lastUpdatedAtMs = new Map<string, number>();
  return {
    apply(data: unknown): RemoteControlChatMessage | null {
      if (!isCursorAssistantPatchEvent(data)) return null;
      const messageId = readString(data, 'messageId');
      if (!messageId) return null;
      const patched = applyAssistantPatches(folded.get(messageId), data);
      if (!patched) return null;
      const message = withPatchedToolVisuals(patched, data);
      folded.set(messageId, message);
      const updatedAtMs = Math.max(
        Date.now(),
        (lastUpdatedAtMs.get(messageId) ?? 0) + 1,
      );
      lastUpdatedAtMs.set(messageId, updatedAtMs);
      return {
        ...persistedMessageToRemoteControlWireMessage(
          {
            scope: input.scope,
            ...(input.workspaceLocalId !== undefined
              ? { workspaceLocalId: input.workspaceLocalId }
              : {}),
            ...(input.worktreeLocalId !== undefined
              ? { worktreeLocalId: input.worktreeLocalId }
              : {}),
            chatId: input.chatId,
            message,
            outputLocators: false,
          },
          input.toolFamilyFor,
        ),
        updatedAtMs,
      };
    },
  };
}

export function isTerminalRuntimeChatEvent(data: unknown): boolean {
  if (!isRecord(data)) return false;
  const type = readString(data, 'type');
  if (type === 'error') return true;
  if (type === 'result') return data.canopy_session_continues !== true;
  if (
    type === 'cancelled' ||
    type === 'turn.completed' ||
    type === 'turn.cancelled' ||
    type === 'turn.failed'
  ) {
    return true;
  }
  if (type === 'codex' && isRecord(data.event)) {
    const eventType = readString(data.event, 'type');
    return (
      eventType === 'turn.completed' ||
      eventType === 'turn.failed' ||
      eventType === 'turn.cancelled'
    );
  }
  return false;
}
