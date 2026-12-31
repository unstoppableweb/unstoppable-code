import type {
  McpQuestionAnswer,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import type { ChatWaitSettlement } from '@canopy/core-runtime/node/agent/waits';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';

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
  if (getDesktopChatWaits().isOpen(requestId)) openedWaits().add(requestId);
  return wait.settled.then(answersOrThrow);
}

export function isPendingRequestOpen(requestId: string): boolean {
  return getDesktopChatWaits().isOpen(requestId);
}

export function isOrphanedSecretRequest(
  question: PersistedPendingQuestion,
): boolean {
  return (
    question.answeredAt === undefined &&
    question.questions.some((entry) => entry.secretRequest !== undefined) &&
    !isPendingRequestOpen(question.requestId)
  );
}

export function isPendingRequestClosed(requestId: string): boolean {
  return (
    openedWaits().has(requestId) && !getDesktopChatWaits().isOpen(requestId)
  );
}

export function forgetPendingRequest(requestId: string): void {
  openedWaits().delete(requestId);
  stoppedRequests.delete(requestId);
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
  forgetPendingRequest(requestId);
}

export function hasPendingRequestsForSession(sessionKey: string): boolean {
  return getDesktopChatWaits().hasOpenForSession(sessionKey, 'question');
}

const stoppedRequests = new Set<string>();

export function noteChatQuestionsStopped(chat: PendingQuestionScope): void {
  const waits = getDesktopChatWaits();
  const stopped = canonicalDaemonChatScope(chat);
  for (const requestId of openedWaits()) {
    const scope = waits.scopeOf(requestId);
    if (scope?.chatId !== chat.chatId) continue;
    const asked = canonicalDaemonChatScope({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    });
    if (
      asked.projectId === stopped.projectId &&
      asked.worktreeId === stopped.worktreeId
    )
      stoppedRequests.add(requestId);
  }
}

export function wasRequestStopped(requestId: string): boolean {
  return stoppedRequests.has(requestId);
}

export const SESSION_LOST_REASON = 'session_destroyed';

export function rejectAllForSession(sessionKey: string): void {
  getDesktopChatWaits().cancelSession(sessionKey, 'question', {
    reason: SESSION_LOST_REASON,
  });
}
