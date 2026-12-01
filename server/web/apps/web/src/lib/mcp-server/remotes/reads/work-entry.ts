import { isRecord } from './snapshot';

/**
 * Chat state a standalone chat's work-entry summary carries. Desktops that do
 * not publish it on the standalone chat itself only report it there.
 */
const WORK_ENTRY_STATE_KEYS = [
  'busy',
  'awaitingApproval',
  'scheduledMessages',
  'turnPhase',
  'backgroundDelegations',
  'backgroundTasks',
  'planReview',
  'steeringCapabilities',
  'model',
  'modelId',
  'modelLabel',
  'modelSelectionMode',
  'providerType',
  'auto',
  'speed',
  'planMode',
  'thinkingLevel',
  'fastMode',
  'knowledge',
  'plugins',
  'pluginSelectionsDetail',
  'pluginSelections',
  'settings',
  'lifecycle',
  'createdAt',
  'updatedAt',
  'workEntryId',
  'workEntryTitle',
  'workEntryCreatedAt',
  'workEntryLastTouchedAt',
  'workEntryLastMessageAt',
  'sidebarItemGroupName',
  'sidebarItemGroupColor',
  'group',
  'chatTurnGroups',
  'inputDelivery',
  'isRunningRun',
  'isStreaming',
  'lastTurn',
  'lastTurnEnd',
  'pendingQuestion',
  'pendingQuestions',
  'queuedMessages',
  'streamingStatus',
  'turnActive',
  'turnElapsedMs',
  'turnTimerStatus',
] as const;

/** Identifies a work-entry chat summary that mirrors a standalone chat. */
export function workEntryChatKey(
  projectLocalId: string | null | undefined,
  workEntryId: string | null | undefined,
  chatId: string,
): string | null {
  return projectLocalId && workEntryId
    ? JSON.stringify([projectLocalId, workEntryId, chatId])
    : null;
}

/** Whether a standalone chat payload carries its own turn state and questions. */
export function publishesChatState(standalonePayload: unknown): boolean {
  return (
    isRecord(standalonePayload) &&
    ('turnActive' in standalonePayload ||
      'pendingQuestions' in standalonePayload)
  );
}

/**
 * Folds the work-entry summary of a standalone chat into the chat's own
 * payload. The desktop publishes a standalone chat both as itself and, once
 * its work entry is loaded, as a worktree chat summary; only the summary may
 * carry the turn state and pending questions. A standalone payload that
 * already carries them wins, and the coarse `hasActiveChat` (true while the
 * chat is open) yields to the summary's turn state.
 */
export function foldWorkEntryState(
  standalonePayload: unknown,
  summaryPayload: unknown,
): Record<string, unknown> {
  const standalone = isRecord(standalonePayload) ? standalonePayload : {};
  if (publishesChatState(standalone)) return { ...standalone };
  const folded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(standalone)) {
    if (key !== 'hasActiveChat') folded[key] = value;
  }
  if (isRecord(summaryPayload)) {
    for (const key of WORK_ENTRY_STATE_KEYS) {
      if (summaryPayload[key] !== undefined) folded[key] = summaryPayload[key];
    }
  }
  return folded;
}
