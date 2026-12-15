// Workflow assistant session diagnostics (CAN-8244) are stored content-free:
// ids, closed enums and numbers only. Shared by Electron main's projection at
// record time and the core-daemon diagnostics log's worktree purge (CAN-9905).
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';

/**
 * Session diagnostic fields that may stay on a workflow session's record:
 * ids and closed enums. Every number and boolean also stays. Anything else,
 * such as an error message, stderr tail, resource name or path, is dropped.
 */
const KEPT_SESSION_DIAGNOSTIC_STRINGS: ReadonlySet<string> = new Set([
  'version',
  'timestamp',
  'kind',
  'sessionKey',
  'projectId',
  'worktreeId',
  'chatId',
  'providerType',
  'turnUserMessageId',
  'eventTurnUserMessageId',
  'emptyCompletionTurnUserMessageId',
  'sessionInstanceId',
  'delegationId',
  'endpoint',
  'claudeAiCredits402Outcome',
  'claudeProcessUntrackedReason',
  'mainErrorKind',
  'reason',
  'resourceKind',
  'queueGateSource',
  'queueGateOwnerId',
  'waitOperationId',
  'waitOutcome',
  'queueDrainGuard',
  'queueDrainWakeEvent',
  'sendFailureReason',
  'recoveryStatus',
  'recoveryStrategy',
  'outcome',
  'source',
  'chatEventDropGate',
  'inputAttemptId',
  'inputGeneration',
  'inputOrigin',
  'inputDeliveryOutcome',
  'inputErrorClass',
  'turnStateInvariant',
  'chatCommandType',
  'chatCommandId',
  'chatCommandOutcome',
  'chatStorageKind',
  'chatStorageAuthority',
  'chatStorageJournalTailReason',
  'chatStorageMaintenanceReason',
  'chatStorageGapStaleComponent',
  'authResumeStatus',
  'authResumeTrigger',
  'decision',
  'scope',
  'targetKind',
  'approvalDecisionSource',
  'worktreeStatsMode',
  'worktreeStatsOutcome',
  'archiveIoStage',
  'archiveIoChildCleanup',
  'archiveIoOutcome',
]);

/** Keeps only numbers, booleans, null and allowlisted id and enum strings. */
export function contentFreeSessionDiagnostic<T extends object>(record: T): T {
  const projected = { ...record };
  for (const key of Object.keys(projected)) {
    const value: unknown = Reflect.get(projected, key);
    const kept =
      value === null ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (typeof value === 'string' && KEPT_SESSION_DIAGNOSTIC_STRINGS.has(key));
    if (!kept) Reflect.deleteProperty(projected, key);
  }
  return projected;
}

/** The same for a retained session diagnostic record. */
export function contentFreeSessionDiagnosticLine(
  line: string,
  parsed: Record<string, unknown>,
): string {
  const scope = parsed.waitScope;
  const workflow =
    parsed.projectId === PIPELINE_EDITOR_PROJECT_ID ||
    (typeof scope === 'object' &&
      scope !== null &&
      Reflect.get(scope, 'projectId') === PIPELINE_EDITOR_PROJECT_ID);
  return workflow ? JSON.stringify(contentFreeSessionDiagnostic(parsed)) : line;
}
