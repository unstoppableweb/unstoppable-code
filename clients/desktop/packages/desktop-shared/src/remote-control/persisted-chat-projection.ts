import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { AgentArtifactReceiptV1 } from '../types/agent-artifacts';
import {
  extractCanonicalAgentArtifacts,
  parseActionSuccessResult,
  serializeAgentArtifactReceipts,
} from '../lib/agent-artifacts';
import { isArtifactDispatchTool } from '../lib/agent-artifact-projection';
import {
  getModelDisplayName,
  type PersistedChatMessage,
  type PersistedChatTab,
} from '../types';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
  RemoteControlTurnTimerAutoRoutedModel,
} from '@canopy/protocol/remote-control/shell';
import {
  REMOTE_CONTROL_CHAT_UNBOUNDED_LIMITS,
  appendContinuedParts,
  isRecord,
  persistedParts as persistedPartsCore,
  delegationRootMessages,
  isVisiblePersistedChatMessage,
  type RemoteControlChatProjectionLimits,
} from '@canopy/agent-transcript';
import { getRemoteControlChatToolFamily } from '../lib/remote-control-tool-family';
import { persistedMessageToRemoteControlWireMessage } from '@canopy/agent-transcript/remote-control/remote-control-wire-message';
import { withTurnTimerEnds } from '@canopy/agent-transcript/remote-control/turn-timer-ends';

export {
  REMOTE_CONTROL_CHAT_PART_TEXT_MAX_CHARS,
  REMOTE_CONTROL_CHAT_SEED_MAX_BYTES,
  REMOTE_CONTROL_CHAT_SEED_MESSAGE_LIMIT,
  REMOTE_CONTROL_CHAT_TEXT_MAX_CHARS,
  REMOTE_CONTROL_CHAT_TRANSCRIPT_MESSAGE_LIMIT,
  deriveRuntimeChatMessageId,
  isRecord,
  limitRemoteControlChatTranscript,
  limitRemoteControlChatTranscriptForSeed,
  limitRemoteControlChatTranscriptForSeedWithMetadata,
  remoteControlChatMessageAttachmentsFromPaths,
  type RemoteControlChatTranscriptSeed,
  summarizeUnknown,
  truncateText,
  truncateToolInput,
} from '@canopy/agent-transcript';

function extractDesktopAgentArtifacts(
  output: string,
  toolName?: string,
): AgentArtifactReceiptV1[] {
  if (typeof toolName === 'string' && toolName.length > 0) {
    if (!isArtifactDispatchTool(toolName)) return [];
    const result = parseActionSuccessResult(output);
    return result ? serializeAgentArtifactReceipts(result.agentArtifacts) : [];
  }
  return extractCanonicalAgentArtifacts(output);
}

export function persistedParts(
  message: PersistedChatMessage,
): RemoteControlChatPart[] {
  return persistedPartsCore(message, getRemoteControlChatToolFamily, {
    includeAccountProxySwitches: true,
    includeClaudeModsSkipped: true,
    includeVoiceTurns: true,
    includeOriginMarkers: true,
    extractAgentArtifacts: extractDesktopAgentArtifacts,
  });
}

export function persistedMessageToRemoteControlMessage(
  input: Parameters<typeof persistedMessageToRemoteControlWireMessage>[0],
  limits?: RemoteControlChatProjectionLimits,
): RemoteControlChatMessage {
  return persistedMessageToRemoteControlWireMessage(
    input,
    getRemoteControlChatToolFamily,
    {
      ...limits,
      extractAgentArtifacts:
        limits?.extractAgentArtifacts ?? extractDesktopAgentArtifacts,
    },
  );
}

export function turnTimerAutoRoutedModelData(
  autoRoutedModels: Readonly<Record<string, string>> | undefined,
  userMessageId: string | undefined,
): RemoteControlTurnTimerAutoRoutedModel | undefined {
  const model =
    userMessageId === undefined ? undefined : autoRoutedModels?.[userMessageId];
  return model === undefined
    ? undefined
    : {
        autoRoutedModel: model,
        autoRoutedModelLabel: getModelDisplayName(model),
      };
}

function withAutoRoutedModel(
  message: RemoteControlChatMessage,
  attribution: RemoteControlTurnTimerAutoRoutedModel | undefined,
): RemoteControlChatMessage {
  if (attribution === undefined || !message.parts) return message;
  return {
    ...message,
    parts: message.parts.map((part) =>
      part.kind === 'turn_timer' && isRecord(part.data)
        ? { ...part, data: { ...part.data, ...attribution } }
        : part,
    ),
  };
}

function isCompletedTurnTimerMessage(message: PersistedChatMessage): boolean {
  return (
    message.role === 'system' &&
    message.blocks.some(
      (block) =>
        block.type === 'turn_timer' &&
        block.turnId === undefined &&
        typeof block.completedAt === 'number',
    )
  );
}

export function projectPersistedChatTranscript(input: {
  scope: 'worktree' | 'standalone' | 'app_advisor';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  chatId: string;
  messages: PersistedChatMessage[];
  fidelity?: 'wire' | 'local';
  autoRoutedModels?: Readonly<Record<string, string>>;
  turnEnds?: PersistedChatTab['turnEnds'];
  unacceptedTurnEnds?: PersistedChatTab['unacceptedTurnEnds'];
  interruptedTurns?: PersistedChatTab['interruptedTurns'];
}): RemoteControlChatMessage[] {
  const limits: RemoteControlChatProjectionLimits | undefined =
    input.fidelity === 'local'
      ? {
          ...REMOTE_CONTROL_CHAT_UNBOUNDED_LIMITS,
          includeInFlightTurnTimers: true,
          includeLocalImageSources: true,
          includeAntigravityVerification: true,
        }
      : { includeAssetReferences: input.scope !== 'app_advisor' };
  const visibleMessages = input.messages.filter(isVisiblePersistedChatMessage);
  const rootMessages = delegationRootMessages(visibleMessages);
  const liveTurnStart = rootMessages.reduce(
    (start, message, index) =>
      isRootUserTurnBoundary(message) ? index : start,
    0,
  );
  let turnUserMessageId: string | undefined;
  let turnTimerConverged = false;
  const projectedRows = rootMessages.map((message, index) => {
    if (isRootUserTurnBoundary(message)) {
      turnUserMessageId = message.id;
      turnTimerConverged = false;
    }
    const messageLimits =
      limits === undefined || index >= liveTurnStart
        ? limits
        : { ...limits, includeInFlightTurnTimers: false };
    const projected = withAutoRoutedModel(
      persistedMessageToRemoteControlMessage(
        {
          scope: input.scope,
          workspaceLocalId: input.workspaceLocalId,
          worktreeLocalId: input.worktreeLocalId,
          chatId: input.chatId,
          message,
          relatedMessages: visibleMessages,
        },
        messageLimits,
      ),
      turnTimerAutoRoutedModelData(input.autoRoutedModels, turnUserMessageId),
    );
    if (
      turnUserMessageId !== undefined &&
      !turnTimerConverged &&
      isCompletedTurnTimerMessage(message)
    ) {
      turnTimerConverged = true;
      return {
        ...projected,
        messageId: `${turnUserMessageId}:turn-timer`,
      };
    }
    return projected;
  });
  return mergeSuffixedPersistedMessages(
    withTurnTimerEnds(rootMessages, projectedRows, input),
  );
}

function mergeSuffixedPersistedMessages(
  messages: RemoteControlChatMessage[],
): RemoteControlChatMessage[] {
  const byId = new Map<string, RemoteControlChatMessage>();
  const out: RemoteControlChatMessage[] = [];
  for (const message of messages) {
    const match = /^(.+):\d+$/.exec(message.messageId);
    const base = match ? byId.get(match[1]) : undefined;
    if (base !== undefined && base.role === message.role) {
      const parts = appendContinuedParts(base, message.parts ?? []);
      const text = [base.text, message.text].filter(Boolean).join('\n\n');
      const createdCandidates = [base.createdAtMs, message.createdAtMs].filter(
        (value): value is number => typeof value === 'number',
      );
      const updatedCandidates = [base.updatedAtMs, message.updatedAtMs].filter(
        (value): value is number => typeof value === 'number',
      );
      Object.assign(base, {
        text,
        status: message.status,
        ...(createdCandidates.length > 0
          ? { createdAtMs: Math.min(...createdCandidates) }
          : {}),
        ...(updatedCandidates.length > 0
          ? { updatedAtMs: Math.max(...updatedCandidates) }
          : {}),
        ...(parts.length > 0 ? { parts } : {}),
        ...(message.hasAgentActivity === true
          ? { hasAgentActivity: true }
          : {}),
      });
      continue;
    }
    byId.set(message.messageId, message);
    out.push(message);
  }
  return out;
}
