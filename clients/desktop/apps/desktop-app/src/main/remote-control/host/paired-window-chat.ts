import { readChatTabsFile } from '../../lib/chat-tabs-reader';
import { remoteBridgeIsOneWindow } from './bridge-window';

/**
 * Whether a paired window's read names a chat that isn't a live tab of its
 * task, such as one archived (CAN-9186, CAN-9383). Readers check it before
 * and after the read, so an archive in between is refused too.
 */
export async function chatClosedForPairedWindow(
  sender: { id: number },
  scope: { projectId: string; worktreeId: string; chatId: string },
): Promise<boolean> {
  return (
    remoteBridgeIsOneWindow(sender) && !(await requestNamesLiveChat(scope))
  );
}

/** Whether a request names a chat that is a live tab of its task. */
export async function requestNamesLiveChat(request: unknown): Promise<boolean> {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('projectId' in request) ||
    !('worktreeId' in request) ||
    !('chatId' in request) ||
    typeof request.projectId !== 'string' ||
    typeof request.worktreeId !== 'string' ||
    typeof request.chatId !== 'string'
  )
    return false;
  const { chatId } = request;
  return (
    await readChatTabsFile(request.projectId, request.worktreeId)
  ).tabs.some((tab) => tab.id === chatId);
}
