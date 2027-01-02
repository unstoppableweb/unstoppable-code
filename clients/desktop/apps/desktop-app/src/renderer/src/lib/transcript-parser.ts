import {
  parseAgentTranscriptLines as parseAgentTranscriptLinesCore,
  setTranscriptModelResolver,
  type ParsedTranscript as CoreParsedTranscript,
  type TranscriptParseOptions,
} from '@canopy/agent-transcript';
import type {
  AgentProviderType,
  AgentUsage,
} from '@canopy/desktop-shared/types';
import {
  getEffectiveModelContextWindow,
  getModelContextWindow,
  getModelDisplayName,
  resolveKnownModel,
  resolveModelAlias,
  resolveRuntimeModel,
} from '@canopy/desktop-shared/types';
import {
  mergeToolResults,
  reorderMessagesForDisplay,
} from '@/components/chat/message-transforms';
import type { DisplayMessage } from '@/components/chat/types';
import type { ChatMessage } from '@/stores/chatStore';

export {
  applyClaudeTranscriptEvent,
  applyCodexTranscriptEvent,
  createEmptyTranscriptReducerState,
  deriveCurrentTaskTodosFromMessages,
  deriveCurrentTodosFromMessages,
  parseAgentTranscriptLinesIncremental,
  pauseOpenTurnTimer,
  pauseTurnTimerBlock,
  resumePausedTurnTimer,
  resumeTurnTimerBlock,
  type TranscriptParseCache,
  type TranscriptParseOptions,
  type TranscriptReducerOptions,
  type TranscriptReducerState,
} from '@canopy/agent-transcript';

setTranscriptModelResolver({
  resolveModelAlias,
  resolveKnownModel,
  resolveRuntimeModel,
  getModelDisplayName,
  getModelContextWindow: (model, aiCreditsRouted) =>
    aiCreditsRouted
      ? getEffectiveModelContextWindow(model, true)
      : getModelContextWindow(model),
});

export interface ParsedTranscript extends CoreParsedTranscript {
  displayMessages: DisplayMessage[];
}

export function buildTranscriptDisplayMessages(
  messages: ChatMessage[],
  agentUsage?: Record<string, AgentUsage>,
): DisplayMessage[] {
  return mergeToolResults(reorderMessagesForDisplay(messages), agentUsage);
}

export function parseAgentTranscriptLines(
  lines: string[],
  preferredProvider?: AgentProviderType,
  parseOptions: TranscriptParseOptions = {},
): ParsedTranscript {
  const core = parseAgentTranscriptLinesCore(
    lines,
    preferredProvider,
    parseOptions,
  );
  return {
    ...core,
    displayMessages: buildTranscriptDisplayMessages(
      core.messages,
      core.agentUsage,
    ),
  };
}
