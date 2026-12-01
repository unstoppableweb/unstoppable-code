import type { ConversationV2State, DeliveryOutboxEntry } from './types';

export type ConversationV2Effect =
  | { readonly type: 'snapshot' }
  | { readonly type: 'recover'; readonly generation: number }
  | { readonly type: 'continue'; readonly sourceSessionId: string }
  | { readonly type: 'post'; readonly clientRequestId: string }
  | { readonly type: 'attach'; readonly streamResume: string };

/** Local content edits apply only before a delivery was ever posted. */
export function isEditableDelivery(entry: DeliveryOutboxEntry): boolean {
  const continuationFailed =
    entry.status === 'failed' && entry.lastErrorCode === 'continuation_failed';
  const unattemptedCreditHeld =
    entry.status === 'failed' &&
    entry.attempts === 0 &&
    entry.lastErrorCode === 'INSUFFICIENT_CREDITS';
  return (
    (entry.status === 'queued' ||
      continuationFailed ||
      unattemptedCreditHeld) &&
    (entry.attempts === 0 || continuationFailed) &&
    entry.input.retryUncertain !== true
  );
}

/** Paused for an open editor in this tab; blocks it and everything after it. */
export function isEditHeldDelivery(entry: DeliveryOutboxEntry): boolean {
  return entry.editHeld === true && isEditableDelivery(entry);
}

function isWritableSession(
  status: ConversationV2State['sessionStatus'],
): boolean {
  return (
    status === 'QUEUED' ||
    status === 'STARTING' ||
    status === 'OPEN' ||
    status === 'RUNNING' ||
    status === 'WAITING_FOR_USER' ||
    status === 'CONTINUE_REQUESTED' ||
    status === 'CANCELLING'
  );
}

function isTerminalSession(
  status: ConversationV2State['sessionStatus'],
): boolean {
  return status !== 'UNKNOWN' && !isWritableSession(status);
}

export function deriveConversationV2Effects(
  state: ConversationV2State,
  nowMs = Number.POSITIVE_INFINITY,
): ConversationV2Effect[] {
  if (state.status === 'revoked') return [];
  const effects: ConversationV2Effect[] = [];
  if (state.status === 'empty' || state.status === 'cached') {
    if (state.snapshotError === null) effects.push({ type: 'snapshot' });
  } else if (state.recovery !== null) {
    if (state.snapshotError === null) {
      effects.push({ type: 'recover', generation: state.recovery.generation });
    }
  } else if (state.attachment === 'detached') {
    const streamResume = state.lastStreamToken ?? state.streamResume;
    if (streamResume !== null) effects.push({ type: 'attach', streamResume });
  }
  const posting = state.outbox.some((entry) => entry.status === 'posting');
  const queued = state.outbox.find((entry) => entry.status !== 'accepted');
  // FIFO: work behind a paused entry is blocked, so it starts nothing either.
  const nextDeliverable = state.outbox.find(
    (entry) => entry.status === 'queued' || isEditHeldDelivery(entry),
  );
  if (
    state.status === 'ready' &&
    isTerminalSession(state.sessionStatus) &&
    state.recovery === null &&
    state.continuation === null &&
    !posting &&
    nextDeliverable !== undefined &&
    !isEditHeldDelivery(nextDeliverable) &&
    // A refusal's Retry-After holds the continuation as it holds the post.
    (nextDeliverable.nextAttemptAtMs ?? 0) <= nowMs
  ) {
    effects.push({
      type: 'continue',
      sourceSessionId: state.binding.sessionId,
    });
  }
  if (
    state.status === 'ready' &&
    isWritableSession(state.sessionStatus) &&
    state.recovery === null &&
    !posting &&
    queued?.status === 'queued' &&
    !isEditHeldDelivery(queued) &&
    (queued.nextAttemptAtMs ?? 0) <= nowMs
  ) {
    effects.push({ type: 'post', clientRequestId: queued.clientRequestId });
  }
  return effects;
}
