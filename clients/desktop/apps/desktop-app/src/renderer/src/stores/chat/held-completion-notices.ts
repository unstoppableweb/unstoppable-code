import {
  isUnreadChatActivityStillStoppedAndUnread,
  maybeFireChatActivityNotification,
  maybeShowUnreadChatToast,
  type UnreadChatToastOptions,
} from './notifications';
import { chatHasCloseBlockingWork } from './slices/revisioned';
import { chatStoreApi } from './store-ref';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import {
  subscribeChatDelegatesSettled,
  type ChatDelegationTarget,
} from '../delegationActivityStore';
import { subscribeChatProviderWorkSettled } from '../liveBackgroundTaskStore';

const RELEASE_SETTLE_MS = 3_000;

export interface CompletionNotice {
  toast: UnreadChatToastOptions | null;
  pings: readonly UnreadChatToastOptions[];
}

const heldNotices = new Map<string, CompletionNotice>();
let stopListening: (() => void) | undefined;

function noticeKey(target: ChatDelegationTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

function mergeNotice(
  held: CompletionNotice | undefined,
  next: CompletionNotice,
): CompletionNotice {
  const latest = next.pings[next.pings.length - 1];
  const toast = next.toast ?? held?.toast ?? null;
  if (!toast || next.toast) return { toast, pings: next.pings };
  return {
    toast: latest
      ? {
          ...toast,
          agentResponsePreview: latest.agentResponsePreview,
          failed: latest.failed,
        }
      : toast,
    pings: [],
  };
}

export function takeCompletionNotice(
  target: ChatDelegationTarget,
  next: CompletionNotice,
): CompletionNotice | null {
  const key = noticeKey(target);
  const held = heldNotices.get(key);
  if (!held && next.toast === null && next.pings.length === 0) return next;
  const notice = mergeNotice(held, next);
  if (
    chatHasCloseBlockingWork(target.projectId, target.worktreeId, target.chatId)
  ) {
    heldNotices.set(key, notice);
    listenForSettledWork();
    return null;
  }
  forget(key);
  return notice;
}

export function showCompletionNotice(notice: CompletionNotice): void {
  if (notice.toast) maybeShowUnreadChatToast(notice.toast);
  for (const ping of notice.pings) maybeFireChatActivityNotification(ping);
}

function forget(key: string): void {
  if (!heldNotices.delete(key) || heldNotices.size > 0) return;
  stopListening?.();
  stopListening = undefined;
}

registerPairedTeardown('held completion notices', (drops) => {
  for (const [key, notice] of heldNotices)
    if (drops(notice.toast?.projectId ?? notice.pings[0]?.projectId))
      forget(key);
});

function listenForSettledWork(): void {
  if (stopListening) return;
  const stopDelegates = subscribeChatDelegatesSettled(releaseWhenIdle);
  const stopProviderWork = subscribeChatProviderWorkSettled(releaseWhenIdle);
  stopListening = (): void => {
    stopDelegates();
    stopProviderWork();
  };
}

function chatStreams(target: ChatDelegationTarget): boolean {
  return (
    chatStoreApi()
      .getState()
      .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
        (tab) => tab.id === target.chatId,
      )?.status === 'streaming'
  );
}

function releaseWhenIdle(target: ChatDelegationTarget): void {
  const key = noticeKey(target);
  if (!heldNotices.has(key)) return;
  setTimeout(() => {
    const notice = heldNotices.get(key);
    if (
      !notice ||
      chatStreams(target) ||
      chatHasCloseBlockingWork(
        target.projectId,
        target.worktreeId,
        target.chatId,
      )
    )
      return;
    forget(key);
    showCompletionNotice({
      toast:
        notice.toast && isUnreadChatActivityStillStoppedAndUnread(notice.toast)
          ? notice.toast
          : null,
      pings: notice.pings.filter(
        (ping) =>
          !ping.requireUnreadBeforeDelivery ||
          isUnreadChatActivityStillStoppedAndUnread(ping),
      ),
    });
  }, RELEASE_SETTLE_MS);
}
