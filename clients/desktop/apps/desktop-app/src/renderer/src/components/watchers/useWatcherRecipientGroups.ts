import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  APP_ADVISOR_PROJECT_ID,
  type AppAdvisorWatcherDestination,
} from '@canopy/desktop-shared/types';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatStore } from '@/stores/chatStore';
import type {
  WatcherRecipientGroup,
  WatcherRecipientOption,
} from './WatcherRecipientPicker';
import type { ChatTab, WorktreeChatState } from '@/stores/chatStore';

const APP_ADVISOR_KEY_PREFIX = `${APP_ADVISOR_PROJECT_ID}/`;

export interface UseWatcherRecipientGroupsOptions {
  worktree?: { projectId: string; worktreeId: string } | null;
}

function tabLabel(title: string | undefined): string {
  const trimmed = title?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'Untitled chat';
}

function isDeliverableChatTab(tab: ChatTab): boolean {
  return tab.kind !== 'file' && tab.readOnly !== true;
}

const NO_FIELDS: readonly string[] = [];

function appAdvisorRecipientFields(
  worktreeChats: Readonly<Record<string, WorktreeChatState>>,
): string[] {
  const fields: string[] = [];
  for (const [key, chat] of Object.entries(worktreeChats)) {
    if (!key.startsWith(APP_ADVISOR_KEY_PREFIX)) continue;
    const entryId = key.slice(APP_ADVISOR_KEY_PREFIX.length);
    for (const tab of chat.tabs)
      if (isDeliverableChatTab(tab)) fields.push(entryId, tab.id, tab.title);
  }
  return fields;
}

function worktreeRecipientFields(
  tabs: readonly ChatTab[] | undefined,
): string[] {
  const fields: string[] = [];
  for (const tab of tabs ?? [])
    if (isDeliverableChatTab(tab)) fields.push(tab.id, tab.title);
  return fields;
}

export function useWatcherRecipientGroups(
  options: UseWatcherRecipientGroupsOptions = {},
): WatcherRecipientGroup[] {
  const projectId = options.worktree?.projectId;
  const worktreeId = options.worktree?.worktreeId;
  const worktreeKey =
    projectId === undefined || worktreeId === undefined
      ? null
      : `${projectId}/${worktreeId}`;

  useEffect(() => {
    void useAppAdvisorStore.getState().hydrateForNavigation();
  }, []);

  const appAdvisorFields = useChatStore(
    useShallow((state) => appAdvisorRecipientFields(state.worktreeChats)),
  );
  const worktreeFields = useChatStore(
    useShallow((state) =>
      worktreeKey === null
        ? NO_FIELDS
        : worktreeRecipientFields(state.worktreeChats[worktreeKey]?.tabs),
    ),
  );
  const worktreeActiveTabId = useChatStore((state) =>
    worktreeKey === null
      ? undefined
      : state.worktreeChats[worktreeKey]?.activeTabId,
  );

  const orchestratorName = useOrchestratorName();
  return useMemo(() => {
    const groups: WatcherRecipientGroup[] = [];

    const appAdvisorOptions: WatcherRecipientOption[] = [];
    for (let index = 0; index + 2 < appAdvisorFields.length; index += 3) {
      const entryId = appAdvisorFields[index];
      const chatId = appAdvisorFields[index + 1];
      const title = appAdvisorFields[index + 2];
      if (entryId === undefined || chatId === undefined || title === undefined)
        continue;
      const destination: AppAdvisorWatcherDestination = {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: entryId,
        chatId,
        chatTitle: title,
      };
      appAdvisorOptions.push({ destination, label: tabLabel(title) });
    }
    groups.push({
      key: 'app-advisor',
      label: orchestratorName,
      maskLabel: orchestratorName !== ORCHESTRATOR_LABEL,
      options: appAdvisorOptions,
    });

    if (projectId !== undefined && worktreeId !== undefined) {
      const worktreeOptions: WatcherRecipientOption[] = [];
      for (let index = 0; index + 1 < worktreeFields.length; index += 2) {
        const chatId = worktreeFields[index];
        const title = worktreeFields[index + 1];
        if (chatId === undefined || title === undefined) continue;
        const destination: AppAdvisorWatcherDestination = {
          projectId,
          worktreeId,
          chatId,
          chatTitle: title,
        };
        worktreeOptions.push({
          destination,
          label: tabLabel(title),
          preferredDefault: chatId === worktreeActiveTabId,
        });
      }
      groups.push({
        key: 'worktree',
        label: 'This worktree',
        options: worktreeOptions,
      });
    }

    return groups;
  }, [
    appAdvisorFields,
    worktreeFields,
    worktreeActiveTabId,
    projectId,
    worktreeId,
    orchestratorName,
  ]);
}
