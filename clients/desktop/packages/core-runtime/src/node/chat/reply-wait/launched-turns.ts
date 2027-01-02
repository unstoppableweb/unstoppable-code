import type {
  ChatRuntimeState,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  readToolSignInWait,
  TOOL_SIGN_IN_WAIT_MS,
  toolSignInStopId,
} from '@canopy/protocol/auth-recovery';
import {
  isChatTurnRun,
  newestChatTurnRun,
  ranAfter,
  readChatTurnLaunchAttemptLedger,
  type ChatTurnLaunchAttemptRecord,
} from '../storage/chat-turn-launch-attempts';
import { recordedTurnEnd } from '../state/lib/chat-turn-ends';

export interface LaunchedTurns {
  readonly launchAttempts: readonly ChatTurnLaunchAttemptRecord[];
  readonly runtimeByChatId: Readonly<Record<string, ChatRuntimeState>>;
}

export function readLaunchAttempts(stored: unknown): {
  readonly launchAttempts: readonly ChatTurnLaunchAttemptRecord[];
  readonly attemptsDropped: boolean;
} {
  if (stored === undefined)
    return { launchAttempts: [], attemptsDropped: false };
  const ledger = readChatTurnLaunchAttemptLedger(stored);
  if (!ledger) throw new Error('The chat turn launch attempts are unreadable');
  return {
    launchAttempts: ledger.records,
    attemptsDropped: ledger.floor > 0,
  };
}

export function newestLaunchAttempt(
  state: LaunchedTurns,
  chatId: string,
  userMessageId: string,
): ChatTurnLaunchAttemptRecord | undefined {
  let newest: ChatTurnLaunchAttemptRecord | undefined;
  for (const attempt of state.launchAttempts)
    if (
      attempt.chatId === chatId &&
      attempt.messageId === userMessageId &&
      (!newest || attempt.admissionGeneration > newest.admissionGeneration)
    )
      newest = attempt;
  return newest;
}

function emptyCompletion(
  runtime: ChatRuntimeState | undefined,
  userMessageId: string,
): boolean {
  return (
    runtime?.error?.code === 'empty_completion' &&
    runtime.emptyCompletionRecovery?.turnUserMessageId === userMessageId
  );
}

function wasSucceeded(
  state: LaunchedTurns,
  attempt: ChatTurnLaunchAttemptRecord,
): boolean {
  return state.launchAttempts.some(
    (other) =>
      other.chatId === attempt.chatId &&
      other.messageId !== attempt.messageId &&
      isChatTurnRun(other) &&
      ranAfter(other, attempt),
  );
}

export interface LaunchedTurnEnd {
  readonly outcome: 'pending' | 'completed' | 'failed' | 'cancelled';
  readonly abandoned?: true;
}

export function launchedTurnEnd(
  state: LaunchedTurns,
  tab: PersistedChatTab,
  userMessageId: string,
  onLostRows?: (attemptRef: string) => void,
): LaunchedTurnEnd | undefined {
  const recorded =
    recordedTurnEnd(tab.turnEnds, userMessageId) ??
    tab.unacceptedTurnEnds?.[userMessageId];
  const attempt = newestLaunchAttempt(state, tab.id, userMessageId);
  if (!attempt) return recorded && { outcome: recorded };
  switch (attempt.state) {
    case 'ended':
      switch (attempt.outcome) {
        case 'completed': {
          const lostRows = attempt.transcriptIncomplete === true;
          if (lostRows) onLostRows?.(attempt.attemptRef);
          return {
            outcome:
              lostRows ||
              recordedTurnEnd(tab.turnEnds, userMessageId) === 'failed' ||
              emptyCompletion(state.runtimeByChatId[tab.id], userMessageId)
                ? 'failed'
                : 'completed',
          };
        }
        case 'failed':
        case 'cancelled':
          return { outcome: attempt.outcome };
        case 'interrupted':
          return wasSucceeded(state, attempt)
            ? { outcome: 'cancelled', abandoned: true }
            : { outcome: 'pending' };
        default:
          return { outcome: 'pending' };
      }
    case 'stopped':
    case 'rejected':
    case 'accept_failed':
      return { outcome: recorded ?? 'pending' };
    default:
      return { outcome: 'pending' };
  }
}

const SIGN_IN_SAVE_GRACE_MS = 30_000;
const signInStopSeen = new Map<string, number>();

export function resumesAfterToolSignIn(
  state: LaunchedTurns,
  tab: PersistedChatTab,
  userMessageId: string,
  now: number,
): boolean {
  let paused: ChatTurnLaunchAttemptRecord | undefined;
  for (const attempt of state.launchAttempts)
    if (
      attempt.chatId === tab.id &&
      attempt.messageId === userMessageId &&
      !attempt.wake &&
      attempt.state !== 'rejected' &&
      attempt.state !== 'accept_failed' &&
      (!paused || attempt.admissionGeneration > paused.admissionGeneration)
    )
      paused = attempt;
  if (
    paused?.state !== 'ended' ||
    paused.outcome !== 'cancelled' ||
    tab.readOnly ||
    wasSucceeded(state, paused)
  )
    return false;
  const { attemptRef, stopRequestId } = paused;
  const wait = readToolSignInWait(stopRequestId);
  if (wait)
    return (
      wait.resume === 'automatic' &&
      now - wait.stoppedAt <= TOOL_SIGN_IN_WAIT_MS
    );
  if (stopRequestId !== toolSignInStopId(attemptRef)) return false;
  const since = signInStopSeen.get(attemptRef) ?? now;
  signInStopSeen.set(attemptRef, since);
  return now - since < SIGN_IN_SAVE_GRACE_MS;
}

const LAUNCH_GRACE_MS = 2 * 60_000;
const admittedSince = new Map<string, number>();

function awaitsLaunch(
  { attemptRef, state, queueEntryId }: ChatTurnLaunchAttemptRecord,
  runtime: ChatRuntimeState | undefined,
  now: number,
): boolean {
  if (state === 'claimed' || state === 'parked') return true;
  if (state !== 'admitted') return false;
  if (
    queueEntryId !== undefined &&
    runtime?.queuedMessageIds.includes(queueEntryId)
  )
    return true;
  const since = admittedSince.get(attemptRef) ?? now;
  admittedSince.set(attemptRef, since);
  return now - since < LAUNCH_GRACE_MS;
}

export function launchedTurnState(
  state: LaunchedTurns,
  tab: PersistedChatTab,
  userMessageId: string,
  now: () => number,
  onLostRows?: (attemptRef: string) => void,
): 'ended' | 'open' | 'never_ran' | undefined {
  const end = launchedTurnEnd(state, tab, userMessageId, onLostRows);
  if (!end) return undefined;
  if (end.outcome !== 'pending') return 'ended';
  const attempt = newestLaunchAttempt(state, tab.id, userMessageId);
  return attempt?.state === 'admitted' &&
    !awaitsLaunch(attempt, state.runtimeByChatId[tab.id], now())
    ? 'never_ran'
    : 'open';
}

export function launchedChatInput(
  state: LaunchedTurns,
  chatId: string,
  now: () => number,
): { state: 'active' | 'pending'; inputId: string } | undefined {
  const attempts = state.launchAttempts.filter(
    (attempt) => attempt.chatId === chatId,
  );
  const newest = newestChatTurnRun(attempts, chatId);
  if (newest?.state === 'accepted')
    return { state: 'active', inputId: newest.messageId };
  const waiting = attempts.find(
    (attempt) =>
      newestLaunchAttempt(state, chatId, attempt.messageId) === attempt &&
      awaitsLaunch(attempt, state.runtimeByChatId[chatId], now()),
  );
  return waiting && { state: 'pending', inputId: waiting.messageId };
}
