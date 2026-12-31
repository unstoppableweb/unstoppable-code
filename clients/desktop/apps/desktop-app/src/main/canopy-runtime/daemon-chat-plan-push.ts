import type { ChatStateChangedEvent } from '@canopy/desktop-shared/types';

const PUSH_WAIT_MS = 5_000;

type Chat = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
};
type PushedReview = { readonly pendingPlanExitRequestId?: string };

const keyOf = (chat: Chat, requestId: string): string =>
  JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId, requestId]);
const waiting = new Map<string, Set<() => void>>();
let openPushes = 0;

export function openPlanReviewPush(): () => void {
  openPushes += 1;
  let open = true;
  return (): void => {
    if (!open) return;
    open = false;
    openPushes -= 1;
    if (openPushes > 0) return;
    for (const answered of [...waiting.values()])
      for (const answer of [...answered]) answer();
  };
}

export function notePlanReviewsPushed(
  {
    projectId,
    worktreeId,
  }: Pick<ChatStateChangedEvent, 'projectId' | 'worktreeId'>,
  chats: ReadonlyMap<string, PushedReview>,
): void {
  for (const [chatId, { pendingPlanExitRequestId }] of chats) {
    if (pendingPlanExitRequestId === undefined) continue;
    const key = keyOf(
      { projectId, worktreeId, chatId },
      pendingPlanExitRequestId,
    );
    for (const answer of [...(waiting.get(key) ?? [])]) answer();
  }
}

export interface PlanReviewPush {
  readonly delivered: (waitMs?: number) => Promise<boolean>;
  readonly stop: () => void;
}

export function watchPlanReviewPush(
  chat: Chat,
  requestId: string,
): PlanReviewPush {
  const key = keyOf(chat, requestId);
  let pushed = false;
  let settle: (() => void) | undefined;
  const answer = (): void => {
    pushed = true;
    settle?.();
  };
  const watchers = waiting.get(key) ?? new Set();
  watchers.add(answer);
  waiting.set(key, watchers);
  return {
    delivered: async (waitMs = PUSH_WAIT_MS) => {
      if (pushed || openPushes === 0) return true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        settle = (): void => {
          clearTimeout(timer);
          resolve();
        };
      });
      return pushed;
    },
    stop: () => {
      watchers.delete(answer);
      if (watchers.size === 0 && waiting.get(key) === watchers)
        waiting.delete(key);
    },
  };
}
