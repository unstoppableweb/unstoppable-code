import { pairedTaskOpen } from './paired-chat-access';
import { isRemoteBridgeSender, remoteBridgeIsOneWindow } from './bridge-window';
import { isLiveChatOfTask } from './live-chat-query';

export async function chatClosedForPairedWindow(
  sender: { id: number },
  scope: { projectId: string; worktreeId: string; chatId: string },
): Promise<boolean> {
  if (!pairedTaskOpen(scope) && isRemoteBridgeSender(sender)) return true;
  return (
    remoteBridgeIsOneWindow(sender) && !(await requestNamesLiveChat(scope))
  );
}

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
  const { projectId, worktreeId, chatId } = request;
  return (
    pairedTaskOpen({ worktreeId }) &&
    isLiveChatOfTask({ projectId, worktreeId, chatId })
  );
}
