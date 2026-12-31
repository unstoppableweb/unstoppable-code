import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import { notifyLedgerSessionEnded } from '../ledger/session-end-sweep-ports';
import { logMainProcessError } from './main-process-logging';

export interface ChatArchiveTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export async function recordChatArchived(
  target: ChatArchiveTarget,
  archivedAt: string,
): Promise<void> {
  await recordChatArchiveHandback(target, archivedAt);
}

export async function recordChatArchiveHandback(
  target: ChatArchiveTarget,
  archivedAt: string,
): Promise<boolean> {
  try {
    const outcome = await notifyLedgerSessionEnded({
      target: { projectId: target.projectId, worktreeId: target.worktreeId },
      actor: { kind: 'chat', originKey: target.chatId },
      recipient: { kind: 'user' },
      reason: 'chat_archived',
      transitionKey: `chat-archive:${target.projectId}:${target.worktreeId}:${target.chatId}:${archivedAt}`,
      transitionAt: archivedAt,
    });
    return outcome !== 'failed';
  } catch {
    return false;
  }
}

export function cancelArchivedChatDeferredToolsReload(
  target: ChatArchiveTarget,
): void {
  deferredToolsReloadCoordinator.removeChat(target);
}

export async function removeArchivedChatDelegateWatchers(
  target: ChatArchiveTarget,
): Promise<void> {
  try {
    const { getAppAdvisorWatcherService } =
      await import('../app-advisor/watchers');
    await getAppAdvisorWatcherService().removeDelegateWatchersForChat(target);
  } catch (error) {
    logMainProcessError(
      `[chatArchiveTab] Failed to remove delegate watchers for ${target.worktreeId}/${target.chatId}:`,
      error,
    );
  }
}
