import type {
  ArchivedChatEntry,
  ChatTabsFile,
} from '@canopy/desktop-shared/types';
import {
  agentSessionRuntime,
  type IdleChatSessionReleaseDecision,
} from '@canopy/core-runtime/node/agent/session';
import { deferredToolsReloadCoordinator } from '../deferred-tools/reload-coordinator';
import type { ChatScopeKey } from '../services/chat-state-contracts';

interface ArchivedChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ArchivedChatStateReads {
  readCompatibilityArchive(
    scope: ChatScopeKey,
    chatId: string,
    fullTranscript: boolean,
  ): Promise<ArchivedChatEntry | null>;
  getCompatibilityTabs(
    scope: ChatScopeKey,
    selection: { chatIds: readonly string[] },
  ): Promise<ChatTabsFile>;
  isDispatchInFlight(target: ChatScopeKey & { chatId: string }): boolean;
}

export function releaseArchivedChatSessionWhenIdle(
  target: ArchivedChatTarget,
  chatState: ArchivedChatStateReads | 'daemon',
): void {
  agentSessionRuntime().releaseChatSessionWhenIdle(target, () =>
    confirmArchivedChatRelease(target, chatState),
  );
}

async function confirmArchivedChatRelease(
  target: ArchivedChatTarget,
  chatState: ArchivedChatStateReads | 'daemon',
): Promise<IdleChatSessionReleaseDecision> {
  if (deferredToolsReloadCoordinator.hasActiveReload(target)) return 'wait';
  if (chatState === 'daemon') return confirmDaemonArchiveRelease(target);
  if (chatState.isDispatchInFlight(target)) return 'wait';
  const scope = { projectId: target.projectId, worktreeId: target.worktreeId };
  const archived = await chatState.readCompatibilityArchive(
    scope,
    target.chatId,
    false,
  );
  if (!archived) return 'retain';
  const live = await chatState.getCompatibilityTabs(scope, {
    chatIds: [target.chatId],
  });
  if (live.tabs.some((tab) => tab.id === target.chatId)) return 'retain';
  if (archived.tab.pendingPlanExit !== undefined) return 'wait';
  return 'release';
}

async function confirmDaemonArchiveRelease(
  target: ArchivedChatTarget,
): Promise<IdleChatSessionReleaseDecision> {
  const { desktopChatReader, readChatSnapshot } =
    await import('./chat-snapshot-reader');
  const { projectId, worktreeId, chatId } = target;
  const snapshot = await readChatSnapshot(
    { projectId, worktreeId },
    desktopChatReader('archived-chat-release'),
    chatId,
  );
  if (
    snapshot.workspaceId !== projectId ||
    snapshot.worktreeId !== worktreeId ||
    snapshot.readOnly ||
    !snapshot.archives.some((entry) => entry.chatId === chatId) ||
    snapshot.tabs.items.some((tab) => tab.chatId === chatId)
  )
    return 'retain';

  const runtime = snapshot.runtimeByChatId[chatId];
  if (
    deferredToolsReloadCoordinator.hasActiveReload(target) ||
    runtime?.activeTurnId ||
    runtime?.queuedMessageIds.length ||
    (runtime &&
      [
        'queued',
        'starting',
        'streaming',
        'awaiting_input',
        'completing',
      ].includes(runtime.status)) ||
    snapshot.queue.some(
      (row) => row.chatId === chatId && row.entries.length > 0,
    )
  )
    return 'wait';
  return 'release';
}
