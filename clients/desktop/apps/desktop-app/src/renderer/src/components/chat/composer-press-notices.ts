import { ownsLocalSend } from '@/stores/chat/local-send-owner';
import { chatScopeKey } from '@/stores/chat/revisioned-sync';
import { STOP_FAILED_TITLE } from '@/stores/chat/slices/messaging';
import type { ChatSurfaceStore } from '@/stores/chat/surface-store';
import { resolveSendIdentity } from '@/stores/workspaceContextStore';
import { ACCOUNT_NOT_READ } from './chatDraftNoticeCopy';

interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

type ChatStore = Pick<ChatSurfaceStore, 'getState' | 'setState'>;

export const SEND_ACCOUNT_UNREAD =
  "Your account couldn't be loaded. Your text is still here. Send it again.";

export async function sendIdentityLoaded(
  store: ChatStore,
  owner: number,
  target: ChatTarget | null,
  releasePress: () => void,
  reportInComposer: (message: string) => void,
): Promise<boolean> {
  const stamp = await resolveSendIdentity(owner);
  if (!ownsLocalSend(owner)) return false;
  if (stamp !== null) return true;
  releasePress();
  if (target) store.getState().showSendRefusal(target, ACCOUNT_NOT_READ);
  else reportInComposer(SEND_ACCOUNT_UNREAD);
  return false;
}

export function clearStopFailedNotice(
  store: ChatStore,
  { projectId, worktreeId, chatId }: ChatTarget,
): void {
  const { chatStateNotices, dismissChatStateNotice } = store.getState();
  if (
    chatStateNotices[chatScopeKey(projectId, worktreeId)]?.title ===
    STOP_FAILED_TITLE
  )
    dismissChatStateNotice(projectId, worktreeId, chatId);
}
