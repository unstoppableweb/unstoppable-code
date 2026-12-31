import type { ApprovalCheck, ApprovalMode } from '@canopy/desktop-shared/types';
import type { ApprovalCheckDisplay, ApprovalOutcome } from './approval-service';

const NO_PROMPT_MESSAGE =
  'This chat has no approval prompt available, so the request was denied.';

export interface RegisteredApprovalSession {
  reevaluatePendingApprovals(
    mode: ApprovalMode,
    previousMode?: ApprovalMode,
  ): Promise<void>;
  check(
    check: ApprovalCheck,
    display: ApprovalCheckDisplay,
  ): Promise<ApprovalOutcome>;
  evaluate(check: ApprovalCheck): Promise<'allow' | 'deny' | 'prompt'>;
}

function chatKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}:${worktreeId}:${chatId}`;
}

const sessionsByChat = new Map<string, Set<RegisteredApprovalSession>>();

export function registerApprovalSession(
  projectId: string,
  worktreeId: string,
  chatId: string,
  session: RegisteredApprovalSession,
): () => void {
  const key = chatKey(projectId, worktreeId, chatId);
  const existing = sessionsByChat.get(key);
  const sessions = existing ?? new Set<RegisteredApprovalSession>();
  if (!existing) {
    sessionsByChat.set(key, sessions);
  }
  sessions.add(session);
  return () => {
    const current = sessionsByChat.get(key);
    if (!current) return;
    current.delete(session);
    if (current.size === 0) {
      sessionsByChat.delete(key);
    }
  };
}

export async function reevaluatePendingApprovalsForChat(
  projectId: string,
  worktreeId: string,
  chatId: string,
  mode: ApprovalMode,
  previousMode?: ApprovalMode,
): Promise<void> {
  const sessions = sessionsByChat.get(chatKey(projectId, worktreeId, chatId));
  if (!sessions || sessions.size === 0) {
    return;
  }
  await Promise.allSettled(
    Array.from(sessions).map((session) =>
      session.reevaluatePendingApprovals(mode, previousMode),
    ),
  );
}

export async function requestChatApproval(
  projectId: string,
  worktreeId: string,
  chatId: string,
  check: ApprovalCheck,
  display: ApprovalCheckDisplay,
): Promise<ApprovalOutcome> {
  const sessions = sessionsByChat.get(chatKey(projectId, worktreeId, chatId));
  const live = sessions ? Array.from(sessions) : [];
  const newest = live[live.length - 1];
  if (!newest) return { decision: 'deny', message: NO_PROMPT_MESSAGE };
  try {
    return await newest.check(check, display);
  } catch {
    return { decision: 'deny', message: NO_PROMPT_MESSAGE };
  }
}

export async function evaluateChatApproval(
  projectId: string,
  worktreeId: string,
  chatId: string,
  check: ApprovalCheck,
): Promise<'allow' | 'deny' | 'prompt' | 'unavailable'> {
  const sessions = sessionsByChat.get(chatKey(projectId, worktreeId, chatId));
  const live = sessions ? Array.from(sessions) : [];
  const newest = live[live.length - 1];
  if (!newest) return 'unavailable';
  try {
    return await newest.evaluate(check);
  } catch {
    return 'unavailable';
  }
}
