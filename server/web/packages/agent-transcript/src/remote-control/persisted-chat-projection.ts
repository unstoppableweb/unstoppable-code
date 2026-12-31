import {
  readAntigravityVerification,
  readSessionResumeFailure,
} from '@canopy/protocol/session-recovery';
import {
  readAutoResumeMetadata,
  type AutoResumeMetadata,
  type ToolInterruption,
} from '@canopy/protocol/remote-control/shell';
import { settledToolInterruption } from '../settlement';
import { readMcpActivationRecord } from '@canopy/protocol/mcp-servers';
import {
  serializeAgentArtifactReceipts,
  type AgentArtifactReceiptV1,
} from '@canopy/protocol/agent-artifacts';
import { isClaudeModsSkippedBlock } from '../lib/claude-mods-skipped';
import { admittedResultCall } from '../lib/admitted-result-call';
import { isClaudeAiCreditsFallbackErrorCode } from '@canopy/protocol/llm-gateway';
import {
  isCodexAccountModelAccessFailure,
  readCodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';
import { isHumanAuthoredUserMessage } from '../transcript-storage';
import {
  isVisiblePersistedChatMessage,
  type PersistedChatBlock,
  type PersistedChatMessage,
} from '../types';
import {
  parseChatAgentSentInfo,
  parseChatWatcherFiredInfo,
  remoteControlChatAssetId,
  pairToolResultOccurrences,
  remoteControlToolOccurrenceId,
  type ChatAgentSentInfo,
  type ChatWatcherFiredInfo,
  type RemoteControlChatMessage,
  type RemoteControlChatPart,
  type RemoteControlChatToolFamily,
} from '@canopy/protocol/remote-control/shell';
import { stripMemoryCitationTags } from '../lib/memory-citation';
import { isRootUserTurnBoundary } from '../lib/turn-boundary';
import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { remoteControlChatMessageAttachmentsFromPaths } from './message-attachments';

export type ToolFamilyResolver = (
  toolName: string,
) => RemoteControlChatToolFamily;

export const REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS = 128_000;
export const REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS = 4_000;
export interface RemoteControlChatProjectionLimits {
  extractAgentArtifacts?: (
    output: string,
    toolName?: string,
  ) => readonly AgentArtifactReceiptV1[];
  textMaxChars?: number;
  partTextMaxChars?: number;
  objectMaxDepth?: number;
  objectMaxKeys?: number;
  arrayMaxItems?: number;
  includeText?: boolean;
  includeAntigravityVerification?: boolean;
  includeInFlightTurnTimers?: boolean;
  includeLocalImageSources?: boolean;
  includeAssetReferences?: boolean;
  unfoldToolResults?: boolean;
  outputLocators?: boolean;
  includeAccountProxySwitches?: boolean;
  includeClaudeModsSkipped?: boolean;
  includeVoiceTurns?: boolean;
  includeOriginMarkers?: boolean;
}

export const REMOTE_CONTROL_CHAT_UNBOUNDED_LIMITS: RemoteControlChatProjectionLimits =
  {
    textMaxChars: Infinity,
    partTextMaxChars: Infinity,
    objectMaxDepth: Infinity,
    objectMaxKeys: Infinity,
    arrayMaxItems: Infinity,
  };
const REMOTE_CONTROL_CHAT_OBJECT_MAX_DEPTH = 3;
const REMOTE_CONTROL_CHAT_OBJECT_MAX_KEYS = 24;
const REMOTE_CONTROL_CHAT_ARRAY_MAX_ITEMS = 24;
export const REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT = 80;

export const REMOTE_CONTROL_CHAT_SEED_MESSAGE_LIMIT = 300;

export const REMOTE_CONTROL_CHAT_SEED_MAX_BYTES = 600_000;

export interface RemoteControlChatTranscriptSeed {
  messages: RemoteControlChatMessage[];
  truncated: boolean;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const codePoint = value.codePointAt(i) ?? 0;
    if (codePoint <= 0x7f) {
      bytes += 1;
    } else if (codePoint <= 0x7ff) {
      bytes += 2;
    } else if (codePoint <= 0xffff) {
      bytes += 3;
    } else {
      bytes += 4;
      i += 1;
    }
  }
  return bytes;
}

export function limitRemoteControlChatTranscriptForSeedWithMetadata(
  messages: RemoteControlChatMessage[],
): RemoteControlChatTranscriptSeed {
  const capped = limitRemoteControlChatTranscript(
    messages,
    REMOTE_CONTROL_CHAT_SEED_MESSAGE_LIMIT,
  );
  let totalBytes = 0;
  let start = capped.length;
  for (let i = capped.length - 1; i >= 0; i -= 1) {
    const size = utf8ByteLength(JSON.stringify(capped[i]));
    if (
      start < capped.length &&
      totalBytes + size > REMOTE_CONTROL_CHAT_SEED_MAX_BYTES
    ) {
      break;
    }
    totalBytes += size;
    start = i;
  }
  return {
    messages: start === 0 ? capped : capped.slice(start),
    truncated: capped.length < messages.length || start > 0,
  };
}

export function limitRemoteControlChatTranscriptForSeed(
  messages: RemoteControlChatMessage[],
): RemoteControlChatMessage[] {
  return limitRemoteControlChatTranscriptForSeedWithMetadata(messages).messages;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function originMarkerPart(
  block: PersistedChatBlock,
  maxChars: number,
): RemoteControlChatPart | undefined {
  const text = (value: string): string => truncateText(value, maxChars);
  switch (block.type) {
    case 'hook_info':
      return {
        kind: 'hook_start',
        data: {
          hookName: text(block.triggerName),
          occurredAt: block.timestamp,
        },
      };
    case 'automation_info':
      return {
        kind: 'automation_start',
        data: {
          occurredAt: block.timestamp,
          ...(block.activityName === undefined
            ? {}
            : { activityName: text(block.activityName) }),
        },
      };
    case 'claude_terminal_sync_warning':
      return {
        kind: 'terminal_sync_warning',
        data: {
          occurredAt: block.timestamp,
          ...(block.message === undefined
            ? {}
            : { message: text(block.message) }),
        },
      };
    case 'session_restart_info':
      return {
        kind: 'session_restart',
        data: {
          occurredAt: block.timestamp,
          ...(block.provider === undefined ? {} : { provider: block.provider }),
        },
      };
    case 'revert_info':
      return {
        kind: 'revert',
        data: { fileCount: block.files.length, occurredAt: block.timestamp },
      };
    case 'rebase_resolution_info':
      return {
        kind: 'rebase_resolution',
        data: {
          conflict: block.kind,
          repoName: text(block.repoName),
          branchName: text(block.branchName),
          occurredAt: block.timestamp,
        },
      };
    case 'builtin_gh_chat_info':
      return {
        kind: 'pull_request_workflow',
        data: {
          workflow: block.kind,
          occurredAt: block.timestamp,
          ...(block.repoName === undefined
            ? {}
            : { repoName: text(block.repoName) }),
          ...(block.branchName === undefined
            ? {}
            : { branchName: text(block.branchName) }),
        },
      };
    case 'approval_safety_denied_info':
      return {
        kind: 'safety_denial',
        data: {
          reason: block.reason,
          command: text(block.command),
          occurredAt: block.timestamp,
        },
      };
    default:
      return undefined;
  }
}

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  const suffix = `\n\n[truncated ${value.length - maxChars} chars]`;
  return `${value.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

export function truncateToolInput(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return truncateText(input, maxChars);
  }
  if (!isRecord(parsed)) return truncateText(input, maxChars);
  const result: Record<string, unknown> = { ...parsed };
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const serialized = JSON.stringify(result);
    if (serialized.length <= maxChars) return serialized;
    let longestKey: string | undefined;
    let longest = 0;
    for (const [key, value] of Object.entries(result))
      if (typeof value === 'string' && value.length > longest) {
        longest = value.length;
        longestKey = key;
      }
    const value = longestKey === undefined ? undefined : result[longestKey];
    if (longestKey === undefined || typeof value !== 'string' || longest <= 64)
      break;
    const excess = serialized.length - maxChars;
    result[longestKey] = truncateText(
      value,
      Math.max(64, longest - excess - 64),
    );
  }
  return truncateText(JSON.stringify(result), maxChars);
}

function renderVerbatimAsMarkdownLiteral(value: string): string {
  return value
    .split(/\r\n|\r|\n/)
    .map((line) => `    ${line}`)
    .join('\n');
}

export function summarizeUnknown(value: unknown, maxChars: number): string {
  try {
    return truncateText(JSON.stringify(value), maxChars);
  } catch {
    return truncateText(String(value), maxChars);
  }
}

function readStringField(
  value: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (!value) {
    return undefined;
  }
  const field = value[key];
  return typeof field === 'string' ? field : undefined;
}

export function deriveRuntimeChatMessageId(
  data: Record<string, unknown>,
  toolResultToolUseId?: string,
): string | undefined {
  if (toolResultToolUseId !== undefined && toolResultToolUseId.length > 0) {
    return `tool:${toolResultToolUseId}`;
  }
  const message = isRecord(data.message) ? data.message : undefined;
  return (
    readStringField(message, 'id') ??
    readStringField(data, 'uuid') ??
    readStringField(data, 'message_id') ??
    readStringField(data, 'id')
  );
}

function truncateRemoteControlData(
  value: unknown,
  limits: {
    textMaxChars: number;
    objectMaxDepth: number;
    objectMaxKeys: number;
    arrayMaxItems: number;
  },
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    return truncateText(value, limits.textMaxChars);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (depth >= limits.objectMaxDepth) {
    return summarizeUnknown(value, limits.textMaxChars);
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, limits.arrayMaxItems)
      .map((item) => truncateRemoteControlData(item, limits, depth + 1));
    if (value.length > limits.arrayMaxItems) {
      items.push(`[truncated ${value.length - limits.arrayMaxItems} items]`);
    }
    return items;
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    const entries = Object.entries(value);
    for (const [key, fieldValue] of entries.slice(0, limits.objectMaxKeys)) {
      result[key] = truncateRemoteControlData(fieldValue, limits, depth + 1);
    }
    if (entries.length > limits.objectMaxKeys) {
      result._truncatedKeys = entries.length - limits.objectMaxKeys;
    }
    return result;
  }
  return summarizeUnknown(value, limits.textMaxChars);
}

export function limitRemoteControlChatTranscript(
  messages: RemoteControlChatMessage[],
  limit: number = REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT,
): RemoteControlChatMessage[] {
  return messages.length <= limit ? messages : messages.slice(-limit);
}

export { pairToolResultOccurrences };

function agentSentWireFields(
  info: ChatAgentSentInfo | undefined,
): Record<string, string> {
  if (!info) return {};
  const { sender } = info;
  if (sender.kind === 'pipeline') {
    return {
      agentSentSenderKind: sender.kind,
      ...(sender.executionId !== undefined
        ? { agentSentExecutionId: sender.executionId }
        : {}),
      ...(sender.pipelineId !== undefined
        ? { agentSentPipelineId: sender.pipelineId }
        : {}),
      ...(sender.stepId !== undefined
        ? { agentSentStepId: sender.stepId }
        : {}),
      ...(sender.automationId !== undefined
        ? { agentSentAutomationId: sender.automationId }
        : {}),
      agentSentChatTitle: info.chatTitle,
      agentSentProjectLabel: info.projectLabel,
    };
  }
  return {
    agentSentSenderKind: sender.kind,
    ...(sender.kind === 'project'
      ? {
          agentSentProjectType: sender.projectType,
          agentSentProjectId: sender.projectId,
        }
      : sender.kind === 'cloud_chat'
        ? { agentSentProjectId: sender.projectId }
        : { agentSentBotId: sender.botId }),
    agentSentTaskId: sender.taskId,
    agentSentChatId: sender.chatId,
    agentSentChatTitle: info.chatTitle,
    agentSentProjectLabel: info.projectLabel,
    ...(info.botName !== undefined ? { agentSentBotName: info.botName } : {}),
  };
}

export function persistedParts(
  message: PersistedChatMessage,
  toolFamilyFor?: ToolFamilyResolver,
  limits: RemoteControlChatProjectionLimits = {},
  relatedMessages: readonly PersistedChatMessage[] = [],
): RemoteControlChatPart[] {
  const partTextMaxChars =
    limits.partTextMaxChars ?? REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS;
  const dataLimits = {
    textMaxChars: partTextMaxChars,
    objectMaxDepth:
      limits.objectMaxDepth ?? REMOTE_CONTROL_CHAT_OBJECT_MAX_DEPTH,
    objectMaxKeys: limits.objectMaxKeys ?? REMOTE_CONTROL_CHAT_OBJECT_MAX_KEYS,
    arrayMaxItems: limits.arrayMaxItems ?? REMOTE_CONTROL_CHAT_ARRAY_MAX_ITEMS,
  };
  const unfoldToolResults = limits.unfoldToolResults === true;
  const pairs = unfoldToolResults
    ? new Map<number, number>()
    : pairToolResultOccurrences(message.blocks, (block) =>
        block.type === 'tool_use' || block.type === 'tool_result'
          ? { kind: block.type, toolUseId: block.toolUseId }
          : undefined,
      );
  const matchedResults = new Set(pairs.values());
  const rowIndex = relatedMessages.findIndex((row) => row.id === message.id);
  const previous =
    rowIndex < 0 ? relatedMessages : relatedMessages.slice(0, rowIndex);
  const revision =
    'revision' in message &&
    typeof message.revision === 'number' &&
    Number.isSafeInteger(message.revision) &&
    message.revision >= 0
      ? message.revision
      : 0;
  const occurrenceAt = (
    ordinal: number,
  ): Pick<RemoteControlChatPart, 'occurrence'> => {
    if (limits.outputLocators === false) return {};
    const block = message.blocks[ordinal];
    const pairing =
      block.type === 'tool_result'
        ? admittedResultCall(message, ordinal, previous, block.toolUseId)
        : {
            authoritative: true,
            call: { rowId: message.id, blockOrdinal: ordinal },
          };
    if (!pairing.authoritative || !pairing.call) return {};
    const id = remoteControlToolOccurrenceId(
      pairing.call.rowId,
      pairing.call.blockOrdinal,
    );
    return id === undefined ? {} : { occurrence: { id, revision } };
  };
  const resolveOriginToolName = (
    block: Extract<
      PersistedChatMessage['blocks'][number],
      { type: 'tool_result' }
    >,
    pairedToolName?: string,
  ): string | undefined => {
    if (pairedToolName) return pairedToolName;
    if (block.toolName.length > 0) return block.toolName;
    for (let i = message.blocks.length - 1; i >= 0; i -= 1) {
      const candidate = message.blocks[i];
      if (
        candidate?.type === 'tool_use' &&
        candidate.toolUseId === block.toolUseId &&
        candidate.toolName.length > 0
      ) {
        return candidate.toolName;
      }
    }
    for (let i = previous.length - 1; i >= 0; i -= 1) {
      const prior = previous[i];
      for (let j = prior.blocks.length - 1; j >= 0; j -= 1) {
        const candidate = prior.blocks[j];
        if (
          candidate?.type === 'tool_use' &&
          candidate.toolUseId === block.toolUseId &&
          candidate.toolName.length > 0
        ) {
          return candidate.toolName;
        }
      }
    }
    return undefined;
  };
  let metadataBytes = 0;
  const receiptMetadata = (
    output: string,
    isError: boolean,
    metadata?: unknown,
    toolName?: string,
  ): { agentArtifacts?: AgentArtifactReceiptV1[] } => {
    if (isError) return {};
    const retained = serializeAgentArtifactReceipts(metadata);
    const receipts = retained.length
      ? retained
      : serializeAgentArtifactReceipts(
          limits.extractAgentArtifacts?.(output, toolName),
        );
    if (!receipts.length) return {};
    const size = new TextEncoder().encode(JSON.stringify(receipts)).byteLength;
    if (metadataBytes + size > 512 * 1024) return {};
    metadataBytes += size;
    return { agentArtifacts: receipts };
  };
  const resultData = (
    block: Extract<
      PersistedChatMessage['blocks'][number],
      { type: 'tool_result' }
    >,
    blockOrdinal: number,
    pairedToolName?: string,
  ): {
    output: string;
    isError: boolean;
    interruption?: ToolInterruption;
    agentArtifacts?: AgentArtifactReceiptV1[];
    outputLocator?: RemoteControlChatPart['outputLocator'];
  } => ({
    output: truncateText(block.output, partTextMaxChars),
    isError: block.isError,
    ...(settledToolInterruption(message, block)
      ? { interruption: settledToolInterruption(message, block) }
      : {}),
    ...receiptMetadata(
      block.output,
      block.isError,
      block.agentArtifacts,
      resolveOriginToolName(block, pairedToolName),
    ),
    ...(limits.outputLocators !== false &&
    (block.fullOutputRef !== undefined ||
      block.output.length > partTextMaxChars)
      ? {
          outputLocator: {
            messageId: message.id,
            blockOrdinal,
            field: 'output',
          },
        }
      : {}),
  });

  const blockParts = message.blocks.map(
    (block, blockIndex): RemoteControlChatPart[] => {
      if (block.type === 'delegated_agent_call') {
        const children = relatedMessages.filter(
          (child) => child.parentBlockId === block.agentBlockId,
        );
        const subBlocks = children.flatMap((child) =>
          persistedParts(child, toolFamilyFor, {
            ...limits,
            partTextMaxChars: Number.POSITIVE_INFINITY,
            includeText: true,
          }).map((part) => ({
            ...part,
            data: {
              ...(isRecord(part.data) ? part.data : {}),
              messageId: child.id,
              occurredAt: child.timestamp,
              sequence: child.delegationSequence,
              ...(child.delegationAuthor !== undefined
                ? { delegationAuthorKind: child.delegationAuthor.kind }
                : {}),
              ...(child.delegationAuthor?.kind === 'agent' &&
              child.delegationAuthor.description !== undefined
                ? {
                    delegationAuthorDescription:
                      child.delegationAuthor.description,
                  }
                : {}),
              ...(child.delegationDelivery !== undefined
                ? { delegationDelivery: child.delegationDelivery }
                : {}),
              ...(child.role === 'user'
                ? agentSentWireFields(parseChatAgentSentInfo(child.agentSent))
                : {}),
            },
          })),
        );
        return [{ kind: 'agent', data: { delegation: block, subBlocks } }];
      }
      if (
        block.type === 'text' &&
        (limits.includeText ||
          (limits.includeAntigravityVerification &&
            block.antigravityVerification !== undefined) ||
          block.providerErrorDetails !== undefined ||
          readSessionResumeFailure(block.sessionResumeFailure) !== undefined ||
          isClaudeAiCreditsFallbackErrorCode(block.errorCode) ||
          isCodexAccountModelAccessFailure(block.modelAccessFailure))
      ) {
        const modelAccessFailure = readCodexAccountModelAccessFailure(
          block.modelAccessFailure,
        );
        const sessionResumeFailure = readSessionResumeFailure(
          block.sessionResumeFailure,
        );
        return [
          {
            kind: 'text',
            data: {
              ...(block.providerErrorDetails !== undefined
                ? { providerErrorDetails: block.providerErrorDetails }
                : {}),
              ...(isClaudeAiCreditsFallbackErrorCode(block.errorCode)
                ? { errorCode: block.errorCode }
                : {}),
              ...(modelAccessFailure ? { modelAccessFailure } : {}),
              ...(sessionResumeFailure ? { sessionResumeFailure } : {}),
              ...(limits.includeAntigravityVerification &&
              block.antigravityVerification
                ? {
                    antigravityVerification: readAntigravityVerification(
                      block.antigravityVerification,
                    ),
                  }
                : {}),
              text: truncateText(
                stripMemoryCitationTags(block.text),
                partTextMaxChars,
              ),
            },
          },
        ];
      }
      if (block.type === 'thinking') {
        return [
          {
            kind: 'thinking',
            data: {
              text: truncateText(
                stripMemoryCitationTags(block.text),
                partTextMaxChars,
              ),
            },
          },
        ];
      }
      if (block.type === 'tool_use') {
        const resultIndex = pairs.get(blockIndex);
        const result =
          resultIndex !== undefined ? message.blocks[resultIndex] : undefined;
        const paired =
          result?.type === 'tool_result' && resultIndex !== undefined
            ? resultData(result, resultIndex, block.toolName)
            : undefined;
        const display = block.display ?? block;
        const rawInput: unknown = display.input;
        const toolFamily = toolFamilyFor?.(display.toolName);
        return [
          {
            kind: 'tool_use',
            ...occurrenceAt(blockIndex),
            ...(toolFamily ? { toolFamily } : {}),
            data: {
              toolUseId: block.toolUseId,
              toolName: display.toolName,
              input:
                typeof rawInput === 'string'
                  ? truncateToolInput(rawInput, dataLimits.textMaxChars)
                  : truncateRemoteControlData(rawInput, dataLimits),
              ...(paired ? { result: paired } : {}),
            },
          },
        ];
      }
      if (block.type === 'tool_result') {
        const visual = block.visualRef
          ? { messageId: message.id, visual: block.visualRef }
          : undefined;
        if (matchedResults.has(blockIndex)) {
          return visual
            ? [
                {
                  kind: 'tool_result',
                  data: { toolUseId: block.toolUseId, ...visual },
                },
              ]
            : [];
        }
        const { outputLocator, ...data } = resultData(block, blockIndex);
        return [
          {
            kind: 'tool_result',
            ...occurrenceAt(blockIndex),
            ...(unfoldToolResults ? { blockOrdinal: blockIndex } : {}),
            ...(outputLocator ? { outputLocator } : {}),
            data: {
              toolUseId: block.toolUseId,
              ...data,
              ...visual,
            },
          },
        ];
      }
      if (block.type === 'file_references') {
        const references = block.references.filter(
          (reference) => reference.kind !== 'plugin',
        );
        if (references.length === 0) return [];
        return [
          {
            kind: 'attachment',
            data: {
              references: truncateRemoteControlData(references, dataLimits),
            },
          },
        ];
      }
      if (block.type === 'image') {
        return [
          {
            kind: 'image',
            data: {
              ...(limits.includeAssetReferences === true
                ? {
                    assetId: remoteControlChatAssetId(
                      message.id,
                      'image',
                      blockIndex,
                    ),
                  }
                : {}),
              ...(limits.includeLocalImageSources === true
                ? {
                    path: block.path,
                    ...(block.dataUrl !== undefined
                      ? { dataUrl: block.dataUrl }
                      : {}),
                  }
                : {}),
              ...(block.alt !== undefined
                ? { alt: truncateText(block.alt, partTextMaxChars) }
                : {}),
            },
          },
        ];
      }
      if (block.type === 'mcp_activation') {
        const record = readMcpActivationRecord(block.record);
        return record ? [{ kind: 'mcp_activation', data: { record } }] : [];
      }
      if (block.type === 'compaction_info') {
        return [
          {
            kind: 'compaction',
            data: {
              occurredAt: block.timestamp,
              provider: block.provider,
              interfaceMode: block.interfaceMode,
              ...(block.reason !== undefined ? { trigger: block.reason } : {}),
              ...(block.summary !== undefined
                ? { summary: truncateText(block.summary, partTextMaxChars) }
                : {}),
            },
          },
        ];
      }
      if (block.type === 'account_proxy_switch') {
        if (limits.includeAccountProxySwitches !== true) return [];
        return [
          {
            kind: 'account_switch',
            data: {
              occurredAt: block.timestamp,
              account: truncateText(block.account, partTextMaxChars),
              ...(block.previousAccount !== undefined
                ? {
                    previousAccount: truncateText(
                      block.previousAccount,
                      partTextMaxChars,
                    ),
                  }
                : {}),
              ...(block.previousAtLimit === true
                ? { previousAtLimit: true }
                : {}),
            },
          },
        ];
      }
      if (limits.includeOriginMarkers === true) {
        const marker = originMarkerPart(block, partTextMaxChars);
        if (marker) return [marker];
      }
      if (block.type === 'voice_turn') {
        if (limits.includeVoiceTurns !== true) return [];
        return [
          {
            kind: 'voice_turn',
            data: {
              speaker: block.speaker,
              text: truncateText(block.text, partTextMaxChars),
              occurredAt: block.timestamp,
            },
          },
        ];
      }
      if (block.type === 'claude_mods_skipped') {
        if (
          limits.includeClaudeModsSkipped !== true ||
          !isClaudeModsSkippedBlock(block)
        ) {
          return [];
        }
        return [
          {
            kind: 'mods_skipped',
            data: {
              occurredAt: block.timestamp,
              mods: block.mods.slice(0, 50).map((mod) => ({
                pluginId: truncateText(mod.pluginId, partTextMaxChars),
                reason: mod.reason,
              })),
            },
          },
        ];
      }
      if (block.type === 'turn_timer') {
        if (
          typeof block.completedAt === 'number' ||
          limits.includeInFlightTurnTimers === true
        ) {
          return [
            {
              kind: 'turn_timer',
              data: {
                ...(block.turnId === undefined ? {} : { turnId: block.turnId }),
                ...(block.userMessageId === undefined
                  ? {}
                  : { userMessageId: block.userMessageId }),
                ...(block.spawnedBy === undefined
                  ? {}
                  : { spawnedBy: block.spawnedBy }),
                startedAt: block.startedAt,
                pausedAt: block.pausedAt,
                resumedAt: block.resumedAt,
                accumulatedPausedDurationMs: block.accumulatedPausedDurationMs,
                completedAt: block.completedAt,
                ...(block.outcome === undefined
                  ? {}
                  : { outcome: block.outcome }),
              },
            },
          ];
        }
        return [];
      }
      if (block.type === 'text' && block.steering) {
        return [
          {
            kind: 'steering',
            data: {
              startsTurn: block.steering.startsTurn,
              ...(block.steering.rootUserMessageId
                ? { rootUserMessageId: block.steering.rootUserMessageId }
                : {}),
              ...(block.asyncQuestionAnswer ? { answersQuestion: true } : {}),
            },
          },
        ];
      }
      return [];
    },
  );
  let textBefore = false;
  let marked = false;
  return blockParts.flatMap((parts, blockIndex) => {
    const block = message.blocks[blockIndex];
    if (textBefore && !marked && parts[0]) {
      marked = true;
      return [{ ...parts[0], followsText: true }, ...parts.slice(1)];
    }
    if (block?.type === 'text' && parts.length === 0 && block.text.trim())
      textBefore = true;
    return parts;
  });
}

export function appendContinuedParts(
  base: { readonly text: string; readonly parts?: RemoteControlChatPart[] },
  appended: readonly RemoteControlChatPart[],
): RemoteControlChatPart[] {
  const earlier = base.parts ?? [];
  const [first, ...rest] = appended;
  return first !== undefined &&
    base.text.trim() !== '' &&
    !earlier.some((part) => part.followsText === true)
    ? [...earlier, { ...first, followsText: true }, ...rest]
    : [...earlier, ...appended];
}

export interface RemoteControlPromptProvenance {
  promptSource: 'human' | 'automated';
  autoResume?: AutoResumeMetadata;
  watcherFired?: ChatWatcherFiredInfo;
  parts: [RemoteControlChatPart];
}

export function remoteControlPromptProvenance(
  message: Pick<
    PersistedChatMessage,
    'role' | 'watcherFired' | 'userMessageSource' | 'autoResume'
  >,
): RemoteControlPromptProvenance {
  const promptSource = isHumanAuthoredUserMessage(message)
    ? 'human'
    : 'automated';
  const autoResume =
    message.userMessageSource === 'auto_resume'
      ? readAutoResumeMetadata(message.autoResume)
      : undefined;
  const watcherFired = parseChatWatcherFiredInfo(message.watcherFired);
  return {
    promptSource,
    ...(autoResume ? { autoResume } : {}),
    ...(watcherFired ? { watcherFired } : {}),
    parts: [
      {
        kind: 'prompt_source',
        data: {
          source: promptSource,
          ...(autoResume ? { autoResume } : {}),
          ...(watcherFired ? { watcherFired } : {}),
        },
      },
    ],
  };
}

export function persistedMessageToRemoteControlMessage(
  input: {
    scope: 'worktree' | 'standalone' | 'app_advisor';
    workspaceLocalId?: string;
    worktreeLocalId?: string;
    chatId: string;
    message: PersistedChatMessage;
    toolFamilyFor?: ToolFamilyResolver;
    relatedMessages?: readonly PersistedChatMessage[];
  },
  limits: RemoteControlChatProjectionLimits = {},
): RemoteControlChatMessage {
  if (!isVisiblePersistedChatMessage(input.message)) {
    throw new Error('Hidden persisted messages cannot be projected');
  }
  const joinedText = input.message.blocks
    .flatMap((block) =>
      block.type === 'text' &&
      block.providerErrorDetails === undefined &&
      !(
        limits.includeAntigravityVerification && block.antigravityVerification
      ) &&
      readSessionResumeFailure(block.sessionResumeFailure) === undefined &&
      !isClaudeAiCreditsFallbackErrorCode(block.errorCode) &&
      !isCodexAccountModelAccessFailure(block.modelAccessFailure)
        ? [
            block.verbatim
              ? renderVerbatimAsMarkdownLiteral(block.text)
              : block.text,
          ]
        : [],
    )
    .filter(Boolean)
    .join('\n\n');
  const text =
    input.message.role === 'assistant'
      ? stripMemoryCitationTags(joinedText)
      : joinedText;
  const parts = persistedParts(
    input.message,
    input.toolFamilyFor,
    limits,
    input.relatedMessages,
  );
  const provenance =
    input.message.role === 'user'
      ? remoteControlPromptProvenance(input.message)
      : undefined;
  if (provenance) parts.push(...provenance.parts);
  const attachments =
    input.message.role === 'user' && input.message.attachmentPaths?.length
      ? remoteControlChatMessageAttachmentsFromPaths(
          input.message.attachmentPaths,
        ).map((attachment, index) => ({
          ...attachment,
          ...(limits.includeAssetReferences === true
            ? {
                assetId: remoteControlChatAssetId(
                  input.message.id,
                  'attachment',
                  index,
                ),
              }
            : {}),
        }))
      : [];
  const hasInFlightTimer =
    limits.includeInFlightTurnTimers === true &&
    input.message.blocks.some(
      (block) =>
        block.type === 'turn_timer' && typeof block.completedAt !== 'number',
    );
  const agentSent =
    input.message.role === 'user'
      ? (parseAgentSentInfo(input.message.agentSent) ?? undefined)
      : undefined;

  return {
    messageId: input.message.id,
    chatId: input.chatId,
    role: input.message.role,
    ...(provenance
      ? {
          promptSource: provenance.promptSource,
          ...(provenance.autoResume
            ? { autoResume: provenance.autoResume }
            : {}),
          ...(provenance.watcherFired
            ? { watcherFired: provenance.watcherFired }
            : {}),
        }
      : {}),
    ...(input.message.role === 'user' && !isRootUserTurnBoundary(input.message)
      ? { continuesTurn: true }
      : {}),
    status:
      input.message.cancelled === true
        ? 'cancelled'
        : hasInFlightTimer
          ? 'streaming'
          : 'complete',
    text: truncateText(
      text,
      limits.textMaxChars ?? REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS,
    ),
    ...(parts.length > 0 ? { parts } : {}),
    ...(input.message.role !== 'user' &&
    input.message.blocks.some((block) => block.type === 'codex_agent_call')
      ? { hasAgentActivity: true }
      : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(agentSent !== undefined ? { agentSent } : {}),
    ...botMessageFields(input.message),
    createdAtMs: input.message.timestamp,
  };
}

function botMessageFields(
  message: PersistedChatMessage,
): Pick<
  RemoteControlChatMessage,
  'silent' | 'silentInput' | 'contextProjectId'
> {
  if (message.role === 'assistant' && message.silent === true) {
    return message.silentInput === 'person' ||
      message.silentInput === 'background'
      ? { silent: true, silentInput: message.silentInput }
      : { silent: true };
  }
  if (
    message.role === 'user' &&
    typeof message.contextProjectId === 'string' &&
    message.contextProjectId.length > 0
  ) {
    return { contextProjectId: message.contextProjectId };
  }
  return {};
}
