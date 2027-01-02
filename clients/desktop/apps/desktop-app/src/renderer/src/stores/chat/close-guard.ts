import type { ChatTab } from './types';
import {
  getOnlyQueuedHookPlaceholderQueueId,
  type QueuedHookPlaceholderTab,
} from './tab-utils';
import {
  selectChatHasLiveDelegates,
  selectWorktreeHasLiveDelegates,
  useDelegationActivityStore,
  type DelegationActivityState,
} from '../delegationActivityStore';
import {
  isWorktreeLiveTasksHydrated,
  selectChatProviderBlocksClose,
  selectWorkspaceProviderBlocksClose,
  selectWorktreeProviderBlocksClose,
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskState,
  type LiveBackgroundTaskWorktreeTarget,
} from '../liveBackgroundTaskStore';
import { useGitHubStore } from '../githubStore';
import { toastStack } from '../toastStore';
import { findWorktreeRemovalRefusal } from '@/lib/worktreeRemovalAdmission';

export const DELEGATES_BLOCK_CLOSE_TOOLTIP =
  'Stop its helper agents to close this chat';

export const DELEGATES_BLOCK_CLOSE_NOTICE =
  'Helper agents are still running. Open background work and stop them to close this chat.';

export function delegatesBlockCloseNotice(): string {
  return DELEGATES_BLOCK_CLOSE_NOTICE;
}

export const DELEGATES_BLOCK_REMOVAL_TOOLTIP =
  'Helper agents are still running here. Stop them first.';

export const BACKGROUND_BLOCKS_CLOSE_TOOLTIP =
  'Stop its background agents and workflows to close this chat';

export const BACKGROUND_BLOCKS_CLOSE_NOTICE =
  'Background agents or workflows are still running. Open background work and stop them to close this chat.';

export const BACKGROUND_BLOCKS_REMOVAL_TOOLTIP =
  'Background agents or workflows are still running here. Stop them first.';

export const BACKGROUND_WORK_CHECK_FAILED =
  "Couldn't check for running background agents or workflows. Try again.";

export function chatTabHasArchivableHistory(
  tab: Pick<ChatTab, 'kind' | 'transcript' | 'messages'>,
): boolean {
  return (
    tab.kind !== 'file' &&
    (tab.transcript?.messageCount ??
      tab.transcript?.committedMessageCount ??
      tab.messages.length) > 0
  );
}

export type ChatCloseBlocker =
  | 'primary'
  | 'active'
  | 'delegates'
  | 'background';

export type RemovalBlocker = 'delegates' | 'background';

export type ChatTabCloseFields = Pick<
  ChatTab,
  'id' | 'kind' | 'role' | 'status' | 'queuedMessages' | 'pendingPlanExit'
> &
  QueuedHookPlaceholderTab;

export function isChatTabTurnActive(tab: ChatTabCloseFields): boolean {
  if (tab.kind === 'file') return false;
  return (
    tab.status === 'streaming' ||
    (tab.queuedMessages.length > 0 &&
      getOnlyQueuedHookPlaceholderQueueId(tab) === null) ||
    tab.pendingPlanExit !== undefined
  );
}

export function getChatTabCloseBlocker(
  tab: ChatTabCloseFields,
  projectId: string,
  worktreeId: string,
  delegationState: DelegationActivityState = useDelegationActivityStore.getState(),
  liveTaskState: Pick<
    LiveBackgroundTaskState,
    'byChat'
  > = useLiveBackgroundTaskStore.getState(),
): ChatCloseBlocker | null {
  if (tab.kind === 'file') return null;
  if (isChatTabTurnActive(tab)) return 'active';
  if (
    selectChatHasLiveDelegates(delegationState, projectId, worktreeId, tab.id)
  ) {
    return 'delegates';
  }
  if (
    selectChatProviderBlocksClose(liveTaskState, projectId, worktreeId, tab.id)
  ) {
    return 'background';
  }
  return tab.role === 'primary' ? 'primary' : null;
}

export function isChatTabBusy(
  tab: ChatTabCloseFields,
  projectId: string,
  worktreeId: string,
  delegationState?: DelegationActivityState,
  liveTaskState?: Pick<LiveBackgroundTaskState, 'byChat'>,
): boolean {
  return (
    getChatTabCloseBlocker(
      tab,
      projectId,
      worktreeId,
      delegationState,
      liveTaskState,
    ) !== null
  );
}

export function closeBlockedTooltip(
  blocker: ChatCloseBlocker | null,
): string | undefined {
  if (blocker === 'delegates') return DELEGATES_BLOCK_CLOSE_TOOLTIP;
  if (blocker === 'background') return BACKGROUND_BLOCKS_CLOSE_TOOLTIP;
  return undefined;
}

export function closeBlockedNotice(
  blockers: Iterable<ChatCloseBlocker | null>,
): string | null {
  let notice: string | null = null;
  for (const blocker of Array.from(blockers)) {
    if (blocker === 'delegates') return delegatesBlockCloseNotice();
    if (blocker === 'background') notice = BACKGROUND_BLOCKS_CLOSE_NOTICE;
  }
  return notice;
}

export function notifyCloseBlocked(
  blockers: Iterable<ChatCloseBlocker | null>,
): void {
  const notice = closeBlockedNotice(blockers);
  if (notice === null) return;
  if (toastStack.getSnapshot().some((toast) => toast.message === notice)) {
    return;
  }
  useGitHubStore.getState().addToast(notice, 'info', undefined, {
    forceInApp: true,
    suppressOsNotification: true,
  });
}

export function getWorktreeRemovalBlocker(
  projectId: string,
  worktreeId: string,
  delegationState: DelegationActivityState = useDelegationActivityStore.getState(),
  liveTaskState: Pick<
    LiveBackgroundTaskState,
    'byChat'
  > = useLiveBackgroundTaskStore.getState(),
): RemovalBlocker | null {
  if (selectWorktreeHasLiveDelegates(delegationState, projectId, worktreeId)) {
    return 'delegates';
  }
  if (selectWorktreeProviderBlocksClose(liveTaskState, projectId, worktreeId)) {
    return 'background';
  }
  return null;
}

export function getWorkspaceRemovalBlocker(
  projectId: string,
  delegationState: Pick<
    DelegationActivityState,
    'byChat'
  > = useDelegationActivityStore.getState(),
  liveTaskState: Pick<
    LiveBackgroundTaskState,
    'byChat'
  > = useLiveBackgroundTaskStore.getState(),
): RemovalBlocker | null {
  if (
    Object.values(delegationState.byChat).some(
      (entry) => entry.projectId === projectId && entry.live + entry.queued > 0,
    )
  ) {
    return 'delegates';
  }
  if (selectWorkspaceProviderBlocksClose(liveTaskState, projectId)) {
    return 'background';
  }
  return null;
}

export function removalBlockedReason(
  blocker: RemovalBlocker | null,
): string | undefined {
  if (blocker === 'delegates') return DELEGATES_BLOCK_REMOVAL_TOOLTIP;
  if (blocker === 'background') return BACKGROUND_BLOCKS_REMOVAL_TOOLTIP;
  return undefined;
}

export async function recheckWorktreeRemovalBlockedReason(
  targets: readonly LiveBackgroundTaskWorktreeTarget[],
): Promise<string | undefined> {
  await useLiveBackgroundTaskStore.getState().ensureWorktreesHydrated(targets);
  if (!targetsHydrated(targets)) return BACKGROUND_WORK_CHECK_FAILED;
  const delegationState = useDelegationActivityStore.getState();
  const liveTaskState = useLiveBackgroundTaskStore.getState();
  const blockers = targets.map((target) =>
    getWorktreeRemovalBlocker(
      target.projectId,
      target.worktreeId,
      delegationState,
      liveTaskState,
    ),
  );
  return removalBlockedReason(
    blockers.includes('delegates')
      ? 'delegates'
      : blockers.includes('background')
        ? 'background'
        : null,
  );
}

export async function recheckWorkspaceRemovalBlockedReason(
  projectId: string,
  worktreeIds: readonly string[],
  sourceAdmissionKind?: 'single-repo' | 'multi-repo',
): Promise<string | undefined> {
  const targets = worktreeIds.map((worktreeId) => ({ projectId, worktreeId }));
  await useLiveBackgroundTaskStore.getState().ensureWorktreesHydrated(targets);
  if (!targetsHydrated(targets)) return BACKGROUND_WORK_CHECK_FAILED;
  const blocked = removalBlockedReason(getWorkspaceRemovalBlocker(projectId));
  if (blocked !== undefined || sourceAdmissionKind === undefined) {
    return blocked;
  }
  const refusal = await findWorktreeRemovalRefusal(
    projectId,
    worktreeIds,
    sourceAdmissionKind,
  );
  return refusal?.message;
}

function targetsHydrated(
  targets: readonly LiveBackgroundTaskWorktreeTarget[],
): boolean {
  return targets.every((target) =>
    isWorktreeLiveTasksHydrated(target.projectId, target.worktreeId),
  );
}
