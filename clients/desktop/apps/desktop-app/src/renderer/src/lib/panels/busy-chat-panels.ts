import { useCallback, useMemo } from 'react';
import type { PanelTabModel } from '@canopy/ui-shared/panels';
import { useChatTabStripSelector } from '@/stores/chatStore';
import {
  isChatTabBusy,
  type ChatTabCloseFields,
} from '@/stores/chat/close-guard';
import {
  useDelegationActivityStore,
  type DelegationActivityState,
} from '@/stores/delegationActivityStore';
import {
  useLiveBackgroundTaskStore,
  type LiveBackgroundTaskState,
} from '@/stores/liveBackgroundTaskStore';

const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

function busyChatSignature(
  tabs: readonly ChatTabCloseFields[],
  projectId: string,
  worktreeId: string,
  delegationState: DelegationActivityState,
  liveTaskState: Pick<LiveBackgroundTaskState, 'byChat'>,
): string {
  return tabs
    .filter((tab) =>
      isChatTabBusy(tab, projectId, worktreeId, delegationState, liveTaskState),
    )
    .map((tab) => tab.id)
    .join(',');
}

export function useBusyChatIds(
  projectId: string | null,
  worktreeId: string | null,
): ReadonlySet<string> {
  const delegationState = useDelegationActivityStore((state) => state);
  const liveTaskByChat = useLiveBackgroundTaskStore((state) => state.byChat);
  const selectBusyIds = useCallback(
    (tabs: readonly ChatTabCloseFields[]): string =>
      projectId === null || worktreeId === null
        ? ''
        : busyChatSignature(tabs, projectId, worktreeId, delegationState, {
            byChat: liveTaskByChat,
          }),
    [projectId, worktreeId, delegationState, liveTaskByChat],
  );
  const signature = useChatTabStripSelector(
    projectId === null || worktreeId === null
      ? null
      : `${projectId}/${worktreeId}`,
    selectBusyIds,
  );
  return useMemo(
    (): ReadonlySet<string> =>
      signature === '' ? EMPTY_IDS : new Set(signature.split(',')),
    [signature],
  );
}

export function isBusyChatPanel(
  tab: Pick<PanelTabModel, 'kind' | 'instance'>,
  busyChatIds: ReadonlySet<string>,
): boolean {
  const chatTabId = tab.kind === 'chat' ? tab.instance?.chatTabId : undefined;
  return chatTabId !== undefined && busyChatIds.has(chatTabId);
}

export function useBusyChatCanCloseTab(
  projectId: string | null,
  worktreeId: string | null,
): ((tab: PanelTabModel) => boolean) | undefined {
  const busyChatIds = useBusyChatIds(projectId, worktreeId);
  return useMemo(
    () =>
      busyChatIds.size === 0
        ? undefined
        : (tab: PanelTabModel): boolean => !isBusyChatPanel(tab, busyChatIds),
    [busyChatIds],
  );
}
