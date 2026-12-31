import { isRecord } from './snapshot';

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
  'pluginSelectionsUnread',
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

export function workEntryChatKey(
  projectLocalId: string | null | undefined,
  workEntryId: string | null | undefined,
  chatId: string,
): string | null {
  return projectLocalId && workEntryId
    ? JSON.stringify([projectLocalId, workEntryId, chatId])
    : null;
}

export function publishesChatState(standalonePayload: unknown): boolean {
  return (
    isRecord(standalonePayload) &&
    ('turnActive' in standalonePayload ||
      'pendingQuestions' in standalonePayload)
  );
}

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
