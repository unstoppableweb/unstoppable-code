import type {
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import type { ChatWaitSettlement } from '@canopy/core-runtime/node/agent/waits';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';

export interface PendingQuestionScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

function questionWaitError(
  settlement: Exclude<ChatWaitSettlement<unknown>, { status: 'answered' }>,
): string {
  switch (settlement.status) {
    case 'expired':
      return 'ask_user_timeout';
    case 'failed':
      return settlement.reason === 'no_client'
        ? 'ask_user_no_client'
        : settlement.reason;
    case 'cancelled':
      return settlement.reason;
  }
}

function answersOrThrow(
  settlement: ChatWaitSettlement<McpQuestionAnswer[]>,
): McpQuestionAnswer[] {
  if (settlement.status === 'answered') return settlement.value;
  throw new Error(questionWaitError(settlement));
}

// The question waits each lifecycle opened, so an answer can tell a wait that
// closed (it expired, or its session ended) from a question restored from
// disk that never had one in this process (CAN-8168). Keyed by the lifecycle,
// so a fresh one starts empty.
const openedQuestionWaits = new WeakMap<object, Set<string>>();

function openedWaits(): Set<string> {
  const lifecycle = getDesktopChatWaits();
  let opened = openedQuestionWaits.get(lifecycle);
  if (!opened) {
    opened = new Set();
    openedQuestionWaits.set(lifecycle, opened);
  }
  return opened;
}

/** True while a question for this session waits on the user. */
export function hasPendingRequestForSession(sessionKey: string): boolean {
  return getDesktopChatWaits().hasOpenForSession(sessionKey, 'question');
}

export function createPendingRequest(
  requestId: string,
  sessionKey: string,
  options?: {
    scope?: PendingQuestionScope;
    timeoutMs?: number;
    onTimeout?: () => void;
  },
): Promise<McpQuestionAnswer[]> {
  const wait = getDesktopChatWaits().open<McpQuestionAnswer[]>({
    waitId: requestId,
    kind: 'question',
    ...(options?.scope
      ? {
          scope: {
            workspaceId: options.scope.projectId,
            worktreeId: options.scope.worktreeId,
            chatId: options.scope.chatId,
          },
        }
      : {}),
    sessionKey,
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    ...(options?.onTimeout ? { onExpired: options.onTimeout } : {}),
  });
  // A wait the lifecycle refused at open (no client) never waited, and its
  // caller stops before persisting the question: nothing to track.
  if (getDesktopChatWaits().isOpen(requestId)) openedWaits().add(requestId);
  return wait.settled.then(answersOrThrow);
}

/** False once the request settled, including at open in the lifecycle's fail mode. */
export function isPendingRequestOpen(requestId: string): boolean {
  return getDesktopChatWaits().isOpen(requestId);
}

/**
 * An unanswered secret request that no wait here can answer: its wait is
 * opened once, before its record is written, and never reopened. Never
 * shown, and never what keeps a chat waiting on the person (CAN-8754).
 */
export function isOrphanedSecretRequest(
  question: PersistedPendingQuestion,
): boolean {
  return (
    question.answeredAt === undefined &&
    question.questions.some((entry) => entry.secretRequest !== undefined) &&
    !isPendingRequestOpen(question.requestId)
  );
}

/**
 * True once a wait this process opened for the request is no longer open: its
 * provider stopped waiting. False for a question restored without one.
 */
export function isPendingRequestClosed(requestId: string): boolean {
  return (
    openedWaits().has(requestId) && !getDesktopChatWaits().isOpen(requestId)
  );
}

/** Forget a consumed question's wait. */
export function forgetPendingRequest(requestId: string): void {
  openedWaits().delete(requestId);
}

export function resolveRequest(
  requestId: string,
  answers: McpQuestionAnswer[],
): boolean {
  return getDesktopChatWaits().answer(requestId, answers);
}

export function rejectRequest(requestId: string, reason: string): boolean {
  const lifecycle = getDesktopChatWaits();
  return reason === 'ask_user_persistence_failed'
    ? lifecycle.fail(requestId, reason)
    : lifecycle.cancel(requestId, {
        reason,
        refuseLateAnswers: reason === 'ask_user_cancelled',
      });
}

export function isAskUserRequestCancelled(requestId: string): boolean {
  return getDesktopChatWaits().refusesLateAnswers(requestId);
}

export function clearAskUserRequestCancellation(requestId: string): void {
  getDesktopChatWaits().forgetLateAnswerRefusal(requestId);
  // Cleared when the request is done, persisted or not.
  forgetPendingRequest(requestId);
}

export function hasPendingRequestsForSession(sessionKey: string): boolean {
  return getDesktopChatWaits().hasOpenForSession(sessionKey, 'question');
}

export function rejectAllForSession(sessionKey: string): void {
  getDesktopChatWaits().cancelSession(sessionKey, 'question', {
    reason: 'session_destroyed',
  });
}
