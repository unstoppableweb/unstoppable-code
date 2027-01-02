import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { useEffect, useMemo, type JSX } from 'react';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useWatcherModalStore } from '@/stores/watcherModalStore';
import { WatcherManagementModal } from './WatcherManagementModal';
import { isVisibleWatcher } from './watcherFilters';
import type { WatcherManagementModalAddConfig } from './WatcherManagementModal';
import { useBotsOn } from '@canopy/ui-app/workflows';
import { useWatcherRecipientGroups } from './useWatcherRecipientGroups';

export function WatcherModalHost(): JSX.Element {
  const target = useWatcherModalStore((s) => s.target);
  const close = useWatcherModalStore((s) => s.close);
  const allWatchers = useAppAdvisorWatchersStore((s) => s.watchers);
  const recipientGroups = useWatcherRecipientGroups();
  const botsOn = useBotsOn();

  useEffect(() => {
    const unsubscribe = useAppAdvisorWatchersStore.getState().subscribeBridge();
    void useAppAdvisorWatchersStore.getState().hydrate();
    return unsubscribe;
  }, []);

  const watchers = useMemo(() => {
    if (!target) return [];
    return allWatchers.filter(
      (watcher) =>
        watcher.target.kind === 'worktree_chat' &&
        watcher.target.projectId === target.projectId &&
        watcher.target.worktreeId === target.worktreeId &&
        watcher.target.chatId === target.chatId &&
        isVisibleWatcher(watcher),
    );
  }, [allWatchers, target]);

  const add = useMemo<WatcherManagementModalAddConfig | null>(() => {
    if (!target) return null;
    const watchedDestinationKeys = new Set(
      watchers.map(
        (watcher) =>
          `${watcher.destination.projectId}/${watcher.destination.worktreeId}/${watcher.destination.chatId}`,
      ),
    );
    const availableRecipientGroups = recipientGroups.map((group) => ({
      ...group,
      options: group.options.filter(
        (option) =>
          !watchedDestinationKeys.has(
            `${option.destination.projectId}/${option.destination.worktreeId}/${option.destination.chatId}`,
          ),
      ),
    }));
    return {
      trigger: 'worktree_chat_completion',
      target: { kind: 'worktree_chat', ...target },
      recipientGroups: availableRecipientGroups,
      heading: 'Watch this chat',
      description: `Notify ${botsOn ? 'a Bot' : `an ${ORCHESTRATOR_LABEL}`} chat when this chat finishes its current turn.`,
    };
  }, [botsOn, target, recipientGroups, watchers]);

  if (!target || !add) return <></>;

  return (
    <WatcherManagementModal
      title="Chat watchers"
      emptyMessage="No watchers are watching this chat yet."
      watchers={watchers}
      onClose={close}
      add={add}
      allowEditFollowUp
    />
  );
}
