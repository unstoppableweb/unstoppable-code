import type {
  ChatInputAttempt,
  ChatInputDeliveryEvent,
  ChatInputDeliveryLedger,
  ChatInputDeliveryRow,
  ChatSteerBlockedReason,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import type { ChatSendMessageRequest } from '@canopy/agent-transcript/chat-state/types';
import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import {
  classifyInputRequest,
  classifyTurnSource,
  isGeneratedInputRequest,
} from '@canopy/agent-transcript/chat-state/input-request-kind';
import { isInternalChatRequest } from '@canopy/agent-transcript/chat-state/internal-chat-row';
import {
  CORE_CHAT_UNDELIVERED_INPUT_STATES,
  CORE_CHAT_UNDELIVERED_INPUTS_MAX,
  type CoreChatUndeliveredInput,
} from '@canopy/protocol/canopy-core';
import {
  isDeliveryEditToken,
  parseChatAgentSentInfo,
  parseChatWatcherFiredInfo,
} from '@canopy/protocol/remote-control/shell/input-delivery';

export type InputLedger = ChatInputDeliveryLedger<ChatSendMessageRequest>;
export type InputRow = ChatInputDeliveryRow<ChatSendMessageRequest>;

export type ChatPickupVerdict = 'accepted' | 'already-accepted' | 'rejected';

export interface InputDeliveryObservation {
  observed: boolean;
  pickup?: ChatPickupVerdict;
}

export type InputHistoryVerdict =
  | { kind: 'found'; attemptId: string }
  | { kind: 'not-found' }
  | { kind: 'unreadable' };

export { classifyTurnSource, isInputLedger };

export const STEER_RESTORE_INTENT = 'steer-restore:';
export const STEER_REQUEUE_INTENT = 'steer-requeue:';
export const isSteerRestoreIntent = (commandId: string): boolean =>
  commandId.startsWith(STEER_RESTORE_INTENT) ||
  commandId.startsWith(STEER_REQUEUE_INTENT);
export const TYPED_STEER_INTENT_MARK = 'typed:';
export const isTypedSteerRestoreIntent = (commandId: string): boolean =>
  isSteerRestoreIntent(commandId) &&
  commandId
    .slice(
      commandId.startsWith(STEER_RESTORE_INTENT)
        ? STEER_RESTORE_INTENT.length
        : STEER_REQUEUE_INTENT.length,
    )
    .startsWith(TYPED_STEER_INTENT_MARK);

export function hasPendingInputWork(ledger: unknown): boolean {
  return (
    isInputLedger(ledger) &&
    ledger.rows.some(
      (row) =>
        ['sending', 'pending', 'cancelling'].includes(row.state) ||
        (row.state === 'cancelled' &&
          row.queueIntent !== undefined &&
          isSteerRestoreIntent(row.queueIntent.commandId) &&
          row.queueIntent.epoch === ledger.epoch),
    )
  );
}

export function queueCopiesTakenByClaims(
  ledger: unknown,
  restoring?: { rowId: string; steerAttemptId?: string },
): ReadonlySet<string> {
  const taken = new Set<string>();
  if (!isInputLedger(ledger)) return taken;
  for (const row of ledger.rows) {
    const restoringRow = row.id === restoring?.rowId;
    const queued = row.state === 'queued' || restoringRow;
    for (const attempt of row.attempts) {
      if (attempt.queueId === undefined) continue;
      if (queued && attempt.queueId === row.id) continue;
      if (restoringRow && attempt.id === restoring?.steerAttemptId) continue;
      taken.add(attempt.queueId);
    }
  }
  return taken;
}

const SUPERSEDED_PICKUP_REASON =
  'A superseded delivery attempt was picked up. Review the provider transcript before retrying this message.';

interface StringPropertyLocation {
  holder: object;
  key: string;
  value: string;
}

interface InputTextShareAttempt {
  createdAt: number;
  order: number;
  submittedText: StringPropertyLocation | undefined;
  hiddenText: StringPropertyLocation | undefined;
}

interface StringPropertyWrite {
  location: StringPropertyLocation;
  expectedValue: string;
  replacement: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function ownDataValue(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function stringPropertyLocation(
  target: object,
  key: string,
): StringPropertyLocation | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (
    !descriptor ||
    !('value' in descriptor) ||
    typeof descriptor.value !== 'string'
  )
    return undefined;
  return { holder: target, key, value: descriptor.value };
}

function hiddenTextLocation(
  payload: unknown,
): StringPropertyLocation | undefined {
  if (!isRecord(payload)) return undefined;
  const context = ownDataValue(payload, 'hiddenContext');
  if (!isRecord(context)) return undefined;
  return stringPropertyLocation(context, 'text');
}

function ownArrayLength(value: object): number | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
  return descriptor &&
    'value' in descriptor &&
    typeof descriptor.value === 'number'
    ? descriptor.value
    : undefined;
}

function isLaterAttempt(
  candidate: InputTextShareAttempt,
  previous: InputTextShareAttempt,
): boolean {
  return (
    candidate.createdAt > previous.createdAt ||
    (candidate.createdAt === previous.createdAt &&
      candidate.order > previous.order)
  );
}

function planRowTextSharing(
  row: Record<string, unknown>,
): StringPropertyWrite[] {
  const payload = ownDataValue(row, 'payload');
  const payloadHiddenText = hiddenTextLocation(payload);
  const attemptsValue = ownDataValue(row, 'attempts');
  if (!isUnknownArray(attemptsValue)) return [];
  const attemptCount = ownArrayLength(attemptsValue);
  if (attemptCount === undefined) return [];

  const attempts: InputTextShareAttempt[] = [];
  for (let index = 0; index < attemptCount; index += 1) {
    const attemptValue = ownDataValue(attemptsValue, String(index));
    if (!isRecord(attemptValue)) continue;
    const createdAt = ownDataValue(attemptValue, 'createdAt');
    if (
      typeof createdAt !== 'number' ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0
    )
      continue;
    const snapshot = ownDataValue(attemptValue, 'payloadSnapshot');
    attempts.push({
      createdAt,
      order: index,
      submittedText: stringPropertyLocation(attemptValue, 'submittedText'),
      hiddenText: hiddenTextLocation(snapshot),
    });
  }

  let sourceHiddenText = payloadHiddenText;
  if (!sourceHiddenText) {
    let newestSnapshotText: InputTextShareAttempt | undefined;
    for (const candidate of attempts) {
      if (!candidate.hiddenText) continue;
      if (!newestSnapshotText || isLaterAttempt(candidate, newestSnapshotText))
        newestSnapshotText = candidate;
    }
    sourceHiddenText = newestSnapshotText?.hiddenText;
  }

  const writes: StringPropertyWrite[] = [];
  if (sourceHiddenText) {
    const originalHiddenText = sourceHiddenText.value;
    const requiredPrefix = `${originalHiddenText}\n\n`;
    let newestMatchingParent: InputTextShareAttempt | undefined;
    for (const candidate of attempts) {
      if (!candidate.submittedText?.value.startsWith(requiredPrefix)) continue;
      if (
        !newestMatchingParent ||
        isLaterAttempt(candidate, newestMatchingParent)
      )
        newestMatchingParent = candidate;
    }
    const canonicalHiddenText = newestMatchingParent?.submittedText
      ? newestMatchingParent.submittedText.value.slice(
          0,
          originalHiddenText.length,
        )
      : originalHiddenText;
    const hiddenTextLocations: StringPropertyLocation[] = [];
    if (payloadHiddenText?.value === originalHiddenText)
      hiddenTextLocations.push(payloadHiddenText);
    for (const candidate of attempts) {
      if (candidate.hiddenText?.value === originalHiddenText)
        hiddenTextLocations.push(candidate.hiddenText);
    }
    for (const location of hiddenTextLocations) {
      writes.push({
        location,
        expectedValue: originalHiddenText,
        replacement: canonicalHiddenText,
      });
    }
  }

  const newestBySubmittedText = new Map<string, InputTextShareAttempt>();
  for (const candidate of attempts) {
    const submittedText = candidate.submittedText;
    if (!submittedText) continue;
    const previous = newestBySubmittedText.get(submittedText.value);
    if (!previous || isLaterAttempt(candidate, previous))
      newestBySubmittedText.set(submittedText.value, candidate);
  }
  for (const candidate of attempts) {
    const submittedText = candidate.submittedText;
    if (!submittedText) continue;
    const newest = newestBySubmittedText.get(submittedText.value);
    if (!newest?.submittedText) continue;
    writes.push({
      location: submittedText,
      expectedValue: submittedText.value,
      replacement: newest.submittedText.value,
    });
  }
  return writes;
}

function applyTextShareWrite(write: StringPropertyWrite): void {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(
      write.location.holder,
      write.location.key,
    );
    if (
      !descriptor ||
      !('value' in descriptor) ||
      descriptor.writable !== true ||
      typeof descriptor.value !== 'string' ||
      descriptor.value !== write.expectedValue
    )
      return;
    Reflect.defineProperty(write.location.holder, write.location.key, {
      ...descriptor,
      value: write.replacement,
    });
  } catch {
    return;
  }
}

export function shareInputLedgerText(ledger: unknown): void {
  try {
    if (!isInputLedger(ledger)) return;
    const rowsValue = ownDataValue(ledger, 'rows');
    if (!isUnknownArray(rowsValue)) return;
    const rowCount = ownArrayLength(rowsValue);
    if (rowCount === undefined) return;

    const writes: StringPropertyWrite[] = [];
    for (let index = 0; index < rowCount; index += 1) {
      const row = ownDataValue(rowsValue, String(index));
      if (isRecord(row)) writes.push(...planRowTextSharing(row));
    }
    for (const write of writes) applyTextShareWrite(write);
  } catch {
    return;
  }
}

export function isHistoryCandidate(
  row: InputRow,
  liveGeneration?: string,
): boolean {
  if (row.dismissedAt !== undefined || row.payload.managedDelegationDeliveryId)
    return false;
  if (row.state === 'uncertain') return true;
  if (!['sending', 'pending', 'cancelling'].includes(row.state)) return false;

  const currentAttempt = row.attempts.find(
    (attempt) => attempt.id === row.currentAttemptId,
  );
  return (
    liveGeneration === undefined ||
    currentAttempt?.generation !== liveGeneration
  );
}

export function inputHistoryVerdict(
  row: InputRow,
  results: ReadonlyMap<string, 'found' | 'not-found' | 'unreadable'>,
): InputHistoryVerdict {
  const found = row.attempts.filter(
    (attempt) =>
      attempt.pickedUpAt !== undefined || results.get(attempt.id) === 'found',
  );
  const currentFound = found.find(
    (attempt) => attempt.id === row.currentAttemptId,
  );
  const foundAttempt = currentFound ?? found[0];
  if (foundAttempt) return { kind: 'found', attemptId: foundAttempt.id };

  if (
    row.attempts.length > 0 &&
    row.attempts.every(
      (attempt) =>
        attempt.pickedUpAt === undefined &&
        results.get(attempt.id) === 'not-found',
    )
  )
    return { kind: 'not-found' };

  return { kind: 'unreadable' };
}

export function resolveInputHistoryNotDelivered(
  ledger: InputLedger,
  rowId: string,
  currentAttemptId: string,
  epoch: number,
  now: number,
  liveGeneration?: string,
): InputLedger {
  if (ledger.epoch !== epoch) return ledger;

  let changed = false;
  const rows = ledger.rows.map((row): InputRow => {
    if (
      row.id !== rowId ||
      row.currentAttemptId !== currentAttemptId ||
      !isHistoryCandidate(row, liveGeneration)
    )
      return row;

    const {
      reason: _reason,
      ordinaryContinuation: _continuation,
      ...rest
    } = row;
    void _reason;
    void _continuation;
    changed = true;
    return {
      ...rest,
      revision: row.revision + 1,
      state: 'cancelled',
      notDelivered: { attemptId: currentAttemptId, at: now },
      ...(isGeneratedInputRequest(row.payload)
        ? { ordinaryContinuation: { attemptId: currentAttemptId, epoch } }
        : {}),
    };
  });
  return changed ? { ...ledger, rows } : ledger;
}

export function observeInputDelivery(
  ledger: InputLedger,
  event: ChatInputDeliveryEvent,
  now: number,
  liveGeneration?: string,
): InputLedger {
  let changed = false;
  const rows = ledger.rows.map((row): InputRow => {
    const index = row.attempts.findIndex(
      (attempt) =>
        attempt.id === event.attemptId &&
        attempt.generation === event.generation &&
        attempt.provider === event.provider,
    );
    if (index < 0) return row;
    const old = row.attempts[index];
    const fields = {
      accepted: 'admittedAt',
      'picked-up': 'pickedUpAt',
      withdrawn: 'withdrawnAt',
      completed: 'completedAt',
      unknown: 'uncertainAt',
    } as const;
    const field = fields[event.phase];
    const freshUncertainty =
      event.phase === 'unknown' &&
      old.uncertainAt !== undefined &&
      old.admittedAt !== undefined &&
      old.admittedAt > old.uncertainAt &&
      old.pickedUpAt === undefined &&
      (row.state === 'cancelling' ||
        event.failure?.class === 'restart' ||
        old.generation !== liveGeneration);
    if (old[field] !== undefined && !freshUncertainty) return row;
    changed = true;
    const attempt = {
      ...old,
      [field]: now,
      ...(event.phase === 'picked-up' &&
      event.startsTurn &&
      event.turnRootAccepted !== false
        ? { rootUserMessageId: row.id }
        : {}),
      ...(event.providerTurnId ? { providerTurnId: event.providerTurnId } : {}),
      ...(event.itemId ? { itemId: event.itemId } : {}),
    };
    const attempts = [...row.attempts];
    attempts[index] = attempt;
    if (row.currentAttemptId !== event.attemptId) {
      return {
        ...row,
        revision: row.revision + 1,
        attempts,
        ...(event.phase === 'picked-up'
          ? {
              state: 'uncertain' as const,
              reason: SUPERSEDED_PICKUP_REASON,
            }
          : {}),
      };
    }
    if (
      attempts.some(
        (candidate) =>
          candidate.id !== row.currentAttemptId &&
          candidate.pickedUpAt !== undefined,
      )
    ) {
      return {
        ...row,
        revision: row.revision + 1,
        attempts,
        state: 'uncertain',
        reason: SUPERSEDED_PICKUP_REASON,
      };
    }
    const conflict =
      attempt.pickedUpAt !== undefined && attempt.withdrawnAt !== undefined;
    const lateAdmission =
      attempt.uncertainAt !== undefined &&
      attempt.admittedAt !== undefined &&
      attempt.admittedAt > attempt.uncertainAt &&
      attempt.generation === liveGeneration;
    const state = conflict
      ? 'uncertain'
      : attempt.pickedUpAt !== undefined
        ? 'picked-up'
        : attempt.uncertainAt !== undefined && !lateAdmission
          ? 'uncertain'
          : attempt.withdrawnAt !== undefined
            ? ['editing', 'queued', 'cancelled'].includes(row.state)
              ? row.state
              : 'cancelled'
            : row.state === 'cancelling'
              ? 'cancelling'
              : row.state === 'uncertain' && !lateAdmission
                ? 'uncertain'
                : attempt.admittedAt !== undefined
                  ? 'pending'
                  : row.state;
    const keepReason = row.state !== 'uncertain' || state === 'uncertain';
    const next: InputRow = {
      ...row,
      revision: row.revision + 1,
      attempts,
      state,
    };
    if (!keepReason) delete next.reason;
    return next;
  });
  return changed ? { ...ledger, rows } : ledger;
}

export const UNCONFIRMED_INPUT_REASON =
  'The provider session ended before delivery was confirmed. This message will not be resent automatically.';

export const MOVE_INTERRUPTED_REASON =
  'Move to queued was interrupted after the provider session ended. Retry Queue to finish the requested move.';

export function restoreInputLedger(
  ledger: InputLedger,
  liveGeneration?: string,
): InputLedger {
  let changed = false;
  const rows = ledger.rows.map((row): InputRow => {
    const attempt = row.attempts.find((a) => a.id === row.currentAttemptId);
    if (
      !attempt ||
      attempt.generation === liveGeneration ||
      !['sending', 'pending', 'cancelling'].includes(row.state)
    )
      return row;
    changed = true;
    if (row.state === 'cancelling' && row.queueIntent) {
      return {
        ...row,
        revision: row.revision + 1,
        state: 'cancelled',
        reason: MOVE_INTERRUPTED_REASON,
      };
    }
    return {
      ...row,
      revision: row.revision + 1,
      state: 'uncertain',
      reason: UNCONFIRMED_INPUT_REASON,
    };
  });
  return changed ? { ...ledger, rows } : ledger;
}

export function settleInputExecution(
  ledger: InputLedger,
  rootUserMessageId: string | undefined,
  status: string,
  now: number,
  onlyUnsettled = false,
): InputLedger {
  if (!rootUserMessageId) return ledger;
  let turnOutcome: NonNullable<ChatInputAttempt['turnOutcome']>;
  switch (status) {
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'interrupted':
      turnOutcome = status;
      break;
    default:
      return ledger;
  }
  let changed = false;
  const rows = ledger.rows.map((row) => {
    let rowChanged = false;
    const attempts = row.attempts.map((attempt) => {
      if (
        attempt.rootUserMessageId !== rootUserMessageId ||
        attempt.pickedUpAt === undefined ||
        (onlyUnsettled && attempt.turnSettledAt !== undefined) ||
        attempt.turnOutcome === turnOutcome
      )
        return attempt;
      changed = rowChanged = true;
      return {
        ...attempt,
        turnOutcome,
        turnSettledAt: now,
      };
    });
    return rowChanged ? { ...row, revision: row.revision + 1, attempts } : row;
  });
  return changed ? { ...ledger, rows } : ledger;
}

export function withSteerBlockedReason(
  published: ChatSteeringCapabilities | undefined,
  reason: ChatSteerBlockedReason | undefined,
): ChatSteeringCapabilities | undefined {
  if (!published || published.steerBlockedReason === reason) return undefined;
  const { steerBlockedReason: _shown, ...rest } = published;
  void _shown;
  return reason === undefined ? rest : { ...rest, steerBlockedReason: reason };
}

export * from './chat-input-bot-origins';

export function projectUndeliveredInputs(
  ledger: unknown,
): CoreChatUndeliveredInput[] {
  if (!isInputLedger(ledger)) return [];
  return ledger.rows
    .flatMap((row): CoreChatUndeliveredInput[] => {
      const { payload } = row;
      const state = CORE_CHAT_UNDELIVERED_INPUT_STATES.find(
        (shown) => shown === row.state,
      );
      if (
        state === undefined ||
        row.dismissedAt !== undefined ||
        row.terminalPlan !== undefined ||
        isInternalChatRequest(payload) ||
        row.attempts.some(
          ({ payloadSnapshot }) =>
            payloadSnapshot !== undefined &&
            isInternalChatRequest(payloadSnapshot),
        )
      )
        return [];
      const watcherFired = parseChatWatcherFiredInfo(payload.watcherFired);
      const agentSent = parseChatAgentSentInfo(payload.agentSent);
      const kind = classifyInputRequest(payload);
      const attachmentCount = payload.attachmentPaths?.length ?? 0;
      return [
        {
          id: row.id,
          revision: row.revision,
          state,
          text: row.text,
          ...(row.draft !== undefined && { draft: row.draft }),
          ...(row.reason !== undefined && { reason: row.reason }),
          ...(row.editResubmits !== undefined && {
            editResubmits: row.editResubmits,
          }),
          ...(isDeliveryEditToken(row.editToken) && {
            editToken: row.editToken,
          }),
          ...(state === 'cancelled' &&
            row.notDelivered !== undefined &&
            row.notDelivered.attemptId === row.currentAttemptId && {
              notDelivered: true as const,
            }),
          ...((kind === 'answer' || kind === 'automation') && {
            generatedBy: kind,
          }),
          ...(watcherFired && { watcherFired: { ...watcherFired } }),
          ...(agentSent && { agentSent: { ...agentSent } }),
          ...(attachmentCount > 0 && { attachmentCount }),
        },
      ];
    })
    .slice(-CORE_CHAT_UNDELIVERED_INPUTS_MAX);
}
