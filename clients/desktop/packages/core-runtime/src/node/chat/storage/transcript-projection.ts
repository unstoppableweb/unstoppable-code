import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type {
  TranscriptTurnFile,
  TurnSummaryCounts,
} from '@canopy/agent-transcript/transcript-storage';
import type {
  TurnGroupOrMessage,
  TurnMessage,
  TurnOutcomeStep,
} from '@canopy/agent-transcript/turn-messages';
import type { TurnOutcomeEvidence } from '@canopy/protocol/remote-control/shell';
import {
  emptyChatInstallSlot,
  installIntoChatSlot,
  type ChatInstallSlot,
} from '../install-slot';

export { mergeToolResults } from '@canopy/agent-transcript/lib/message-transforms';
export type { TurnOutcomeStep } from '@canopy/agent-transcript/turn-messages';

/** What a counted step does and whether a result arrived, by step id. */
export interface TurnStepCall {
  kind: string;
  answered: boolean;
}

/**
 * The display helpers the persisted turn index is built from. The index must
 * match what the UI renders, so the store never carries its own copy: each
 * host installs the one shared implementation.
 */
export interface ChatTranscriptProjection {
  isArtifactDispatchTool(toolName: string): boolean;
  groupIntoTurns(
    messages: TurnMessage[],
    options?: { readonly trailingTurnSettled?: boolean },
  ): TurnGroupOrMessage[];
  splitFinalMessages(messages: TurnMessage[]): {
    intermediateMessages: TurnMessage[];
    finalMessages: TurnMessage[];
    trailingToolMessages: TurnMessage[];
  };
  computeTurnSummary(assistantMessages: TurnMessage[]): TurnSummaryCounts;
  getTurnOutcomeStepStates(
    countedMessages: readonly TurnMessage[],
    blockedIds: ReadonlySet<string>,
    evidence?: TurnOutcomeEvidence,
  ): Map<string, TurnOutcomeStep['outcome'] | undefined>;
  getTurnSafetyDeniedToolUseIds(
    receiptMessages: readonly TurnMessage[],
    turnUserMessageId?: string,
  ): string[];
  getTurnStepCalls(
    countedMessages: readonly TurnMessage[],
  ): Map<string, TurnStepCall>;
  countTurnRecoveredFailures(
    calls: ReadonlyMap<string, TurnStepCall>,
    states: ReadonlyMap<string, TurnOutcomeStep['outcome'] | undefined>,
  ): number;
  reorderMessagesForDisplay(
    messages: PersistedChatMessage[],
    options?: { readonly indexOrder?: boolean },
  ): PersistedChatMessage[];
  collectTurnFiles(
    messages: readonly TurnMessage[],
    retained?: readonly TranscriptTurnFile[],
  ): TranscriptTurnFile[];
}

export class ChatTranscriptProjectionUnavailableError extends Error {
  readonly code = 'chat_transcript_projection_unavailable';

  constructor() {
    super('No transcript projection is installed for chat storage');
    this.name = 'ChatTranscriptProjectionUnavailableError';
  }
}

export class ChatTranscriptProjectionConflictError extends Error {
  readonly code = 'chat_transcript_projection_conflict';

  constructor() {
    super(
      'A different transcript projection is already installed for chat storage',
    );
    this.name = 'ChatTranscriptProjectionConflictError';
  }
}

const projectionSlot: ChatInstallSlot<ChatTranscriptProjection> =
  emptyChatInstallSlot<ChatTranscriptProjection>();

/** Installs the host's projection once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installChatTranscriptProjection(
  projection: ChatTranscriptProjection,
): () => void {
  return installIntoChatSlot(projectionSlot, projection, {
    conflict: () => new ChatTranscriptProjectionConflictError(),
  });
}

function projection(): ChatTranscriptProjection {
  const installed = projectionSlot.installed;
  if (installed === undefined)
    throw new ChatTranscriptProjectionUnavailableError();
  return installed;
}

export function isArtifactDispatchTool(toolName: string): boolean {
  return projection().isArtifactDispatchTool(toolName);
}

export function groupIntoTurns(
  messages: TurnMessage[],
  options?: { readonly trailingTurnSettled?: boolean },
): TurnGroupOrMessage[] {
  return projection().groupIntoTurns(messages, options);
}

export function splitFinalMessages(
  messages: TurnMessage[],
): ReturnType<ChatTranscriptProjection['splitFinalMessages']> {
  return projection().splitFinalMessages(messages);
}

export function computeTurnSummary(
  assistantMessages: TurnMessage[],
): TurnSummaryCounts {
  return projection().computeTurnSummary(assistantMessages);
}

export function getTurnOutcomeStepStates(
  countedMessages: readonly TurnMessage[],
  blockedIds: ReadonlySet<string>,
  evidence?: TurnOutcomeEvidence,
): Map<string, TurnOutcomeStep['outcome'] | undefined> {
  return projection().getTurnOutcomeStepStates(
    countedMessages,
    blockedIds,
    evidence,
  );
}

export function getTurnSafetyDeniedToolUseIds(
  receiptMessages: readonly TurnMessage[],
  turnUserMessageId?: string,
): string[] {
  return projection().getTurnSafetyDeniedToolUseIds(
    receiptMessages,
    turnUserMessageId,
  );
}

export function getTurnStepCalls(
  countedMessages: readonly TurnMessage[],
): Map<string, TurnStepCall> {
  return projection().getTurnStepCalls(countedMessages);
}

export function countTurnRecoveredFailures(
  calls: ReadonlyMap<string, TurnStepCall>,
  states: ReadonlyMap<string, TurnOutcomeStep['outcome'] | undefined>,
): number {
  return projection().countTurnRecoveredFailures(calls, states);
}

export function reorderMessagesForDisplay(
  messages: PersistedChatMessage[],
  options?: { readonly indexOrder?: boolean },
): PersistedChatMessage[] {
  return projection().reorderMessagesForDisplay(messages, options);
}

export function collectTurnFiles(
  messages: readonly TurnMessage[],
  retained?: readonly TranscriptTurnFile[],
): TranscriptTurnFile[] {
  return projection().collectTurnFiles(messages, retained);
}
