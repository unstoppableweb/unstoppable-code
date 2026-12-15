import {
  parseChatAgentSentInfo,
  type ChatInputDeliveryLedger,
} from '@canopy/protocol/remote-control/shell';
import type { ChatSendMessageRequest } from './types';

export type InputLedger = ChatInputDeliveryLedger<ChatSendMessageRequest>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function optionalStrings(
  value: Record<string, unknown>,
  keys: string[],
): boolean {
  return keys.every(
    (key) => value[key] === undefined || typeof value[key] === 'string',
  );
}

/** Stored provenance is evidence, not authority; unsupported facts stay inert. */
function isAgentSenderProvenance(value: unknown): boolean {
  if (
    !record(value) ||
    value.version !== 1 ||
    typeof value.capturedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.capturedAt)) ||
    typeof value.acceptedInputId !== 'string' ||
    !value.acceptedInputId.trim() ||
    !record(value.owner)
  )
    return false;
  const sender = parseChatAgentSentInfo({
    sender: value.sender,
    chatTitle: 'Sender',
    projectLabel: 'Project',
  })?.sender;
  if (sender?.kind === 'bot') return value.owner.kind === 'none';
  if (sender?.kind === 'pipeline') {
    // A run's owner, and the agent chat that started it when one did.
    const origin = value.agentOrigin;
    if (
      origin !== undefined &&
      !(
        record(origin) &&
        ['projectId', 'worktreeId', 'chatId'].every(
          (key) => typeof origin[key] === 'string' && origin[key].trim(),
        )
      )
    )
      return false;
  } else if (sender?.kind !== 'project') return false;
  return (
    value.owner.kind === 'personal' ||
    (value.owner.kind === 'organization' &&
      typeof value.owner.organizationId === 'string' &&
      value.owner.organizationId.trim().length > 0)
  );
}

function isChatSendMessagePayload(
  value: unknown,
): value is Record<string, unknown> {
  if (!record(value)) return false;
  return (
    ['projectId', 'worktreeId', 'chatId', 'userMessageId', 'text'].every(
      (key) => typeof value[key] === 'string',
    ) &&
    (value.nativeAutomationRunInputId === undefined ||
      value.nativeAutomationRunInputId === value.userMessageId) &&
    (value.agentSenderProvenance === undefined ||
      isAgentSenderProvenance(value.agentSenderProvenance)) &&
    (!record(value.hiddenContext) ||
      value.hiddenContext.kind !== 'agent-sender-context' ||
      typeof value.hiddenContext.text === 'string') &&
    (value.inputMode === undefined ||
      value.inputMode === 'typed' ||
      value.inputMode === 'voice') &&
    (value.attachmentPaths === undefined ||
      (Array.isArray(value.attachmentPaths) &&
        value.attachmentPaths.every(
          (path: unknown) => typeof path === 'string',
        ))) &&
    (value.fileReferences === undefined ||
      (Array.isArray(value.fileReferences) &&
        value.fileReferences.every(
          (file: unknown) =>
            record(file) &&
            typeof file.absolutePath === 'string' &&
            typeof file.displayPath === 'string',
        ))) &&
    (value.attachmentPromptContexts === undefined ||
      (Array.isArray(value.attachmentPromptContexts) &&
        value.attachmentPromptContexts.every(
          (context: unknown) =>
            record(context) &&
            typeof context.attachmentPath === 'string' &&
            ['in-app-browser-resource', 'linear-ticket'].includes(
              String(context.promptKind),
            ),
        )))
  );
}

/** Unknown versions and malformed identities survive storage but remain inert. */
export function isInputLedger(value: unknown): value is InputLedger {
  if (
    !record(value) ||
    value.version !== 1 ||
    !nonnegativeInteger(value.epoch) ||
    !Array.isArray(value.rows)
  )
    return false;
  const rowIds = new Set<string>();
  const attemptIds = new Set<string>();
  return value.rows.every((row: unknown) => {
    if (
      !record(row) ||
      typeof row.id !== 'string' ||
      !row.id ||
      rowIds.has(row.id) ||
      !nonnegativeInteger(row.revision) ||
      row.revision === 0 ||
      !nonnegativeInteger(row.createdAt) ||
      typeof row.text !== 'string' ||
      typeof row.settingsKey !== 'string' ||
      ![
        'sending',
        'pending',
        'cancelling',
        'editing',
        'cancelled',
        'picked-up',
        'uncertain',
        'queued',
      ].includes(String(row.state)) ||
      !optionalStrings(row, ['currentAttemptId', 'draft', 'reason']) ||
      (row.dismissedAt !== undefined && !nonnegativeInteger(row.dismissedAt)) ||
      (row.editResubmits !== undefined &&
        typeof row.editResubmits !== 'boolean') ||
      (row.queueIntent !== undefined &&
        (!record(row.queueIntent) ||
          typeof row.queueIntent.commandId !== 'string' ||
          !row.queueIntent.commandId ||
          (row.queueIntent.epoch !== undefined &&
            !nonnegativeInteger(row.queueIntent.epoch)) ||
          (row.queueIntent.remote !== undefined &&
            typeof row.queueIntent.remote !== 'boolean'))) ||
      (row.origin !== undefined &&
        row.origin !== 'desktop' &&
        row.origin !== 'portal') ||
      (row.ordinaryContinuation !== undefined &&
        (!record(row.ordinaryContinuation) ||
          typeof row.ordinaryContinuation.attemptId !== 'string' ||
          !row.ordinaryContinuation.attemptId ||
          !nonnegativeInteger(row.ordinaryContinuation.epoch))) ||
      (row.ordinaryOnly !== undefined && row.ordinaryOnly !== true) ||
      (row.hostOnly !== undefined && row.hostOnly !== true) ||
      (row.notDelivered !== undefined &&
        (!record(row.notDelivered) ||
          typeof row.notDelivered.attemptId !== 'string' ||
          !row.notDelivered.attemptId ||
          !nonnegativeInteger(row.notDelivered.at))) ||
      !record(row.payload) ||
      !Array.isArray(row.attempts)
    )
      return false;
    rowIds.add(row.id);
    if (!isChatSendMessagePayload(row.payload)) return false;
    const ownAttemptIds = new Set<string>();
    if (
      !row.attempts.every((attempt: unknown) => {
        if (
          !record(attempt) ||
          typeof attempt.id !== 'string' ||
          !attempt.id ||
          attemptIds.has(attempt.id) ||
          typeof attempt.generation !== 'string' ||
          !attempt.generation ||
          (attempt.provider !== 'claude' && attempt.provider !== 'codex') ||
          !nonnegativeInteger(attempt.createdAt) ||
          !optionalStrings(attempt, [
            'submittedText',
            'displayText',
            'providerTurnId',
            'itemId',
            'rootUserMessageId',
            'queueId',
          ]) ||
          ![
            'admittedAt',
            'pickedUpAt',
            'withdrawnAt',
            'completedAt',
            'uncertainAt',
            'turnSettledAt',
          ].every(
            (key) =>
              attempt[key] === undefined || nonnegativeInteger(attempt[key]),
          ) ||
          (attempt.turnOutcome !== undefined &&
            (typeof attempt.turnOutcome !== 'string' ||
              !['completed', 'failed', 'cancelled', 'interrupted'].includes(
                attempt.turnOutcome,
              ))) ||
          (attempt.payloadSnapshot !== undefined &&
            !isChatSendMessagePayload(attempt.payloadSnapshot)) ||
          (attempt.target !== undefined &&
            (!record(attempt.target) ||
              typeof attempt.target.sessionId !== 'string' ||
              !attempt.target.sessionId ||
              (attempt.target.turnId !== undefined &&
                (typeof attempt.target.turnId !== 'string' ||
                  !attempt.target.turnId))))
        )
          return false;
        attemptIds.add(attempt.id);
        ownAttemptIds.add(attempt.id);
        return true;
      })
    )
      return false;
    const currentAttemptId = row.currentAttemptId;
    if (currentAttemptId !== undefined && typeof currentAttemptId !== 'string')
      return false;
    return (
      currentAttemptId === undefined || ownAttemptIds.has(currentAttemptId)
    );
  });
}
