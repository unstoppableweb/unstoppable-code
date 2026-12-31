import { randomUUID } from 'node:crypto';
import type { PersistedChatTurnState } from '@canopy/agent-transcript/turn';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { isPersistedChatMessage } from '@canopy/core-runtime/node/chat/storage/persisted-chat-message-validation';
import { isInputLedger } from '../../chat-input-delivery';
import { normalizeOrgMemoryTurn } from '../../lib/org-memory';
import { usageLimitInterruptionEndedByTurn } from '../../lib/usage-limit-interruption';
import {
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  isSetAutoArchiveRequestedEventData,
  type ArchivedTurnFence,
  type ChangedFileInfo,
  type PersistedChatTab,
  type TurnDiffTreeRef,
} from '../../types';
import { isRootAgentContinuationEvent } from './chat-turn-audit';
import { settleTerminalAgentImports } from './terminal-input';

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isChangedFileInfo(value: unknown): value is ChangedFileInfo {
  if (!isRecord(value)) return false;
  return (
    typeof value.path === 'string' &&
    typeof value.status === 'string' &&
    [
      'added',
      'modified',
      'deleted',
      'renamed',
      'copied',
      'unmerged',
      'type-changed',
      'untracked',
      'unknown',
    ].includes(value.status) &&
    typeof value.insertions === 'number' &&
    Number.isFinite(value.insertions) &&
    typeof value.deletions === 'number' &&
    Number.isFinite(value.deletions) &&
    isOptionalString(value.previousPath) &&
    isOptionalString(value.repoId) &&
    isOptionalString(value.repoName)
  );
}

function isTurnDiffTreeRef(value: unknown): value is TurnDiffTreeRef {
  return (
    isRecord(value) &&
    typeof value.startTree === 'string' &&
    typeof value.endTree === 'string' &&
    isOptionalString(value.repoId) &&
    isOptionalString(value.startHeadCommitSha)
  );
}

export function applyTrustedEventMetadata(
  tab: PersistedChatTab,
  data: Record<string, unknown>,
  now: number,
): PersistedChatTab {
  if (data.canopy_fork_model_context === 'fresh' && tab.forkedFrom) {
    return {
      ...tab,
      forkedFrom: { ...tab.forkedFrom, modelContext: 'fresh' },
    };
  }
  if (
    data.type === 'org_memory_used' &&
    data.localChatId === tab.id &&
    typeof data.localMessageId === 'string' &&
    tab.messages.some(
      (message) =>
        message.id === data.localMessageId && message.role === 'user',
    )
  ) {
    const memory = normalizeOrgMemoryTurn(data);
    if (memory) {
      return {
        ...tab,
        memoryByMessageId: {
          ...tab.memoryByMessageId,
          [data.localMessageId]: memory,
        },
      };
    }
  }
  if (data.type === 'claude_terminal_transcript_sync') {
    tab = settleTerminalAgentImports(
      tab,
      Array.isArray(data.messages)
        ? data.messages.filter(isPersistedChatMessage)
        : [],
      now,
    );
    const settingsSync = isRecord(data.settingsSync) ? data.settingsSync : {};
    const model =
      typeof settingsSync.model === 'string' && settingsSync.model.length > 0
        ? settingsSync.model
        : undefined;
    const turnDiffs = readTerminalTurnDiffs(data.turnDiffs);
    return {
      ...tab,
      ...(model ? { model, providerType: 'claude' as const } : {}),
      ...(typeof settingsSync.planMode === 'boolean'
        ? { planMode: settingsSync.planMode }
        : {}),
      ...(turnDiffs ? { turnDiffs: { ...tab.turnDiffs, ...turnDiffs } } : {}),
    };
  }
  if (
    data.type === 'turn_diff' &&
    typeof data.userMessageId === 'string' &&
    Array.isArray(data.files) &&
    data.files.every(isChangedFileInfo) &&
    typeof data.totalInsertions === 'number' &&
    typeof data.totalDeletions === 'number' &&
    typeof data.capturedAt === 'number'
  ) {
    return {
      ...tab,
      turnDiffs: {
        ...tab.turnDiffs,
        [data.userMessageId]: {
          files: data.files,
          totalInsertions: data.totalInsertions,
          totalDeletions: data.totalDeletions,
          capturedAt: data.capturedAt,
          ...(Array.isArray(data.treeRefs) &&
          data.treeRefs.every(isTurnDiffTreeRef)
            ? { treeRefs: data.treeRefs }
            : {}),
        },
      },
    };
  }
  if (isSetAutoArchiveRequestedEventData(data)) {
    return {
      ...tab,
      autoArchive: data.enabled ? true : undefined,
    };
  }
  if (data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE) {
    const acceptedId =
      typeof data.canopy_turn_user_message_id === 'string'
        ? data.canopy_turn_user_message_id
        : undefined;
    const acceptedTab: PersistedChatTab = {
      ...tab,
      ...(acceptedId ? { lastAcceptedUserMessageId: acceptedId } : {}),
    };
    if (isInputLedger(tab.inputDelivery)) {
      acceptedTab.inputDelivery = {
        ...tab.inputDelivery,
        rows: tab.inputDelivery.rows.map((row) =>
          row.id === data.canopy_turn_user_message_id &&
          // A queued row's turn consumed the queue's only copy of the input.
          (row.payload.agentSenderProvenance || row.state === 'queued')
            ? { ...row, state: 'picked-up', revision: row.revision + 1 }
            : row,
        ),
      };
    }
    if (acceptedId && tab.unacceptedTurnEnds?.[acceptedId]) {
      const ends = { ...tab.unacceptedTurnEnds };
      delete ends[acceptedId];
      if (Object.keys(ends).length > 0) acceptedTab.unacceptedTurnEnds = ends;
      else delete acceptedTab.unacceptedTurnEnds;
    }
    // The accepted turn's own limit can be committed before its acceptance;
    // only a notice of an earlier interruption ends (CAN-8555 I3).
    if (
      usageLimitInterruptionEndedByTurn(
        tab.llmProviderUsageLimitBanner?.interruptedTurnId,
        acceptedId,
      )
    ) {
      delete acceptedTab.llmProviderUsageLimitBanner;
      delete acceptedTab.dismissedLlmProviderUsageLimitBannerKey;
    }
    delete acceptedTab.claudeUsageLimitBanner;
    delete acceptedTab.dismissedClaudeUsageLimitBannerKey;
    const consumedIds = new Set(
      Array.isArray(data.canopy_consumed_pending_system_instruction_ids)
        ? data.canopy_consumed_pending_system_instruction_ids.filter(
            (value): value is string => typeof value === 'string',
          )
        : [],
    );
    if (consumedIds.size === 0 || !tab.pendingSystemInstructions?.length) {
      return acceptedTab;
    }
    const pendingSystemInstructions = tab.pendingSystemInstructions.filter(
      (instruction) => !consumedIds.has(instruction.id),
    );
    return {
      ...acceptedTab,
      pendingSystemInstructions:
        pendingSystemInstructions.length > 0
          ? pendingSystemInstructions
          : undefined,
    };
  }
  return tab;
}

/** An archive incarnation and cutoff (contracts §5), never a start permit. */
export function archiveTurnFence(
  tab: PersistedChatTab,
  turn: PersistedChatTurnState | undefined,
  archivedAtMs: number,
): ArchivedTurnFence {
  const closedTurnId = turn?.current?.id ?? turn?.lastEnded?.id;
  return {
    version: 1,
    archiveEpoch: randomUUID(),
    archivedAtMs,
    ...(closedTurnId ? { closedTurnId } : {}),
    ...(tab.sdkSessionId ? { providerSessionId: tab.sdkSessionId } : {}),
  };
}

export function shouldResumeAutoArchivedChat(
  data: Record<string, unknown>,
): boolean {
  return (
    data.type === 'canopy_user_prompt' ||
    data.type === CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE ||
    isRootAgentContinuationEvent(data) ||
    (data.type === 'system' &&
      data.subtype === 'init' &&
      data.canopy_turn_revival === true)
  );
}

export function readTerminalTurnDiffs(
  value: unknown,
): PersistedChatTab['turnDiffs'] {
  if (!isRecord(value)) return undefined;
  const result: NonNullable<PersistedChatTab['turnDiffs']> = {};
  for (const [userMessageId, candidate] of Object.entries(value)) {
    if (
      !isRecord(candidate) ||
      !Array.isArray(candidate.files) ||
      !candidate.files.every(isChangedFileInfo) ||
      typeof candidate.totalInsertions !== 'number' ||
      typeof candidate.totalDeletions !== 'number' ||
      typeof candidate.capturedAt !== 'number'
    ) {
      continue;
    }
    result[userMessageId] = {
      files: candidate.files,
      totalInsertions: candidate.totalInsertions,
      totalDeletions: candidate.totalDeletions,
      capturedAt: candidate.capturedAt,
      ...(Array.isArray(candidate.treeRefs) &&
      candidate.treeRefs.every(isTurnDiffTreeRef)
        ? { treeRefs: candidate.treeRefs }
        : {}),
    };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
