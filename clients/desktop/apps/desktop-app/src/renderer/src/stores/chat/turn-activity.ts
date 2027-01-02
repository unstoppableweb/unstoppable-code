import type { ChatRuntimeState } from '@canopy/desktop-shared/types';
import { startingTurnUserMessageId } from './provisional-first-send';
import { canonicalTurnStateFor } from './turn-confirmation';
import type { ChatTab } from './types';

export type ComposerTurnActivity = 'active' | 'sending' | 'idle';

export function composerTurnActivity(
  tab: Pick<ChatTab, 'status' | 'sendingLease'>,
  runtime: Pick<ChatRuntimeState, 'status'> | undefined,
  now: number,
): ComposerTurnActivity {
  if (runtime) {
    if (canonicalTurnStateFor(runtime) === 'active') return 'active';
  } else if (tab.status === 'streaming') {
    return 'active';
  }
  const lease = tab.sendingLease;
  return lease?.state === 'pending' && now < lease.deadline
    ? 'sending'
    : 'idle';
}

export type LocalTurnActivity =
  | 'streaming'
  | 'dispatching'
  | 'recoverable'
  | 'idle';

function localDispatchFailureAt(
  tab: ChatTab,
  runtime: ChatRuntimeState | undefined,
): number | undefined {
  if (tab.status !== 'error') return undefined;
  const error =
    runtime?.status === 'failed' && runtime.error?.message === tab.error
      ? runtime.error
      : undefined;
  const occurredAt = error ? Date.parse(error.occurredAt) : undefined;
  const canonicalFailureAt =
    occurredAt !== undefined && Number.isFinite(occurredAt)
      ? occurredAt
      : undefined;
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const message = tab.messages[index];
    if (
      message.role === 'system' &&
      message.blocks.some(
        (block) => block.type === 'text' && block.text === tab.error,
      )
    ) {
      return canonicalFailureAt === undefined
        ? message.timestamp
        : Math.max(message.timestamp, canonicalFailureAt);
    }
  }
  return canonicalFailureAt;
}

export function localTurnActivity(
  tab: ChatTab,
  now: number,
  runtime?: ChatRuntimeState,
): LocalTurnActivity {
  if (tab.status === 'streaming') return 'streaming';
  const lease = tab.sendingLease;
  const failureAt = localDispatchFailureAt(tab, runtime);
  if (
    lease?.state === 'pending' &&
    now < lease.deadline &&
    (failureAt === undefined || failureAt < lease.issuedAt)
  ) {
    return 'dispatching';
  }
  const provisional = tab.provisionalFirstSend;
  const pending = !(
    provisional?.phase === 'queued' &&
    provisional.userMessageId === tab.pendingTurn?.userMessageId
  )
    ? tab.pendingTurn
    : undefined;
  const startingId = startingTurnUserMessageId(
    tab.status === 'error' ? { ...tab, status: 'idle' } : tab,
  );
  const bridgeId = pending?.userMessageId ?? startingId;
  const bridgeAt = pending?.timerMessage.timestamp ?? provisional?.submittedAt;
  if (lease?.state === 'expired' || lease?.state === 'pending') {
    const newerBridge =
      bridgeId !== undefined &&
      bridgeId !== lease.userMessageId &&
      bridgeAt !== undefined &&
      bridgeAt > lease.issuedAt;
    if (!newerBridge) return 'recoverable';
  }
  if (tab.status === 'error') {
    if (
      bridgeId === undefined ||
      failureAt === undefined ||
      bridgeAt === undefined ||
      bridgeAt <= failureAt
    ) {
      return 'recoverable';
    }
  }
  return bridgeId !== undefined ? 'dispatching' : 'idle';
}
