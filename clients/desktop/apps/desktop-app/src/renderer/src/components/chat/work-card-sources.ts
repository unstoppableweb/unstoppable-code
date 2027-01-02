import { useEffect, useState } from 'react';
import type {
  PersistedChatTab,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  filterVisibleWorkspaceItems,
  useProjectsStore,
} from '@/stores/projectsStore';

let pendingRead: Promise<readonly SidebarItem[]> | null = null;
let lastRead: readonly SidebarItem[] = [];

function readSavedProjects(fresh: boolean): Promise<readonly SidebarItem[]> {
  if (pendingRead !== null && !fresh) return pendingRead;
  const read = window.api.loadProjects().then((file) => {
    const items = filterVisibleWorkspaceItems(file.items);
    lastRead = items;
    return items;
  });
  pendingRead = read;
  const clear = (): void => {
    if (pendingRead === read) pendingRead = null;
  };
  read.then(clear, clear);
  return read;
}

function hasWorktree(project: SidebarItem, worktreeId: string): boolean {
  return (
    !('worktrees' in project) ||
    project.worktrees.some((candidate) => candidate.uuid === worktreeId)
  );
}

export function useWorkCardProject(
  projectId: string | null,
  worktreeId: string | null,
): SidebarItem | undefined {
  const storeLoaded = useProjectsStore((s) => s.hasHydratedProjects);
  const fromStore = useProjectsStore((s) =>
    projectId === null
      ? undefined
      : s.projects.find((candidate) => candidate.id === projectId),
  );
  const [read, setRead] = useState<SidebarItem | undefined>(undefined);
  useEffect(() => {
    if (storeLoaded || projectId === null) return undefined;
    let cancelled = false;
    const find = (items: readonly SidebarItem[]): SidebarItem | undefined =>
      items.find((candidate) => candidate.id === projectId);
    const complete = (found: SidebarItem | undefined): boolean =>
      found !== undefined &&
      (worktreeId === null || hasWorktree(found, worktreeId));
    const cached = find(lastRead);
    if (complete(cached)) {
      setRead(cached);
      return undefined;
    }
    void readSavedProjects(false)
      .then(async (items) => {
        const first = find(items);
        if (complete(first)) return first;
        const again = find(await readSavedProjects(true));
        return again ?? first;
      })
      .then((found) => {
        if (!cancelled) setRead(found);
      })
      .catch((error: unknown) => reportClientAppError(error));
    return (): void => {
      cancelled = true;
    };
  }, [storeLoaded, projectId, worktreeId]);
  return storeLoaded ? fromStore : read;
}

export interface ChatTurnRead {
  readonly active: boolean;
  readonly replyShown: boolean;
  readonly stopped?: boolean;
  readonly unread: boolean;
}

function latestTurnEnd(
  tab: PersistedChatTab,
): { readonly stopped: boolean; readonly endedAt: number } | null {
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const message = tab.messages[index];
    if (message?.role !== 'user') continue;
    const ended = tab.turnEnds?.[message.id];
    if (ended !== undefined)
      return { stopped: ended.outcome === 'cancelled', endedAt: ended.endedAt };
    const unaccepted = tab.unacceptedTurnEnds?.[message.id];
    return unaccepted === undefined
      ? null
      : { stopped: unaccepted === 'cancelled', endedAt: 0 };
  }
  let latest: { readonly stopped: boolean; readonly endedAt: number } | null =
    null;
  for (const ended of Object.values(tab.turnEnds ?? {}))
    if (latest === null || ended.endedAt > latest.endedAt)
      latest = {
        stopped: ended.outcome === 'cancelled',
        endedAt: ended.endedAt,
      };
  const lastMessageAt = tab.transcript?.lastMessageAt ?? 0;
  return latest !== null && latest.endedAt >= lastMessageAt ? latest : null;
}

export function latestTurnStopped(tabs: readonly PersistedChatTab[]): boolean {
  let newestMessageAt = 0;
  let newestTab: PersistedChatTab | undefined;
  for (const tab of tabs) {
    const at = tab.transcript?.lastMessageAt ?? 0;
    if (newestTab === undefined || at > newestMessageAt) {
      newestMessageAt = at;
      newestTab = tab;
    }
  }
  let latest: { readonly stopped: boolean; readonly endedAt: number } | null =
    null;
  for (const tab of tabs) {
    const ended = latestTurnEnd(tab);
    if (ended === null) continue;
    if (tab !== newestTab && ended.endedAt < newestMessageAt) continue;
    if (latest === null || ended.endedAt > latest.endedAt) latest = ended;
  }
  return latest?.stopped === true;
}

export async function readWorkEntryStopped(scope: {
  readonly projectId: string;
  readonly entryId: string;
}): Promise<boolean> {
  try {
    const tabs = await window.api.chat.loadTabs({
      projectId: scope.projectId,
      worktreeId: scope.entryId,
    });
    return latestTurnStopped(tabs.tabs);
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

function lastRole(tab: PersistedChatTab): 'user' | 'assistant' | undefined {
  const fromTranscript = tab.transcript?.lastMessageRole;
  if (fromTranscript !== undefined) return fromTranscript;
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const role = tab.messages[index]?.role;
    if (role === 'user' || role === 'assistant') return role;
  }
  return undefined;
}

export async function readCodeChatTurn(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<ChatTurnRead> {
  const request = { projectId: scope.projectId, worktreeId: scope.worktreeId };
  const sessions = await window.api.chat.activeSessions(request);
  if (sessions.activeChatIds.includes(scope.chatId)) {
    return { active: true, replyShown: false, unread: false };
  }
  const tabs = await window.api.chat.loadTabs(request);
  const tab = tabs.tabs.find((candidate) => candidate.id === scope.chatId);
  const unread = tab?.unread === true;
  return {
    active: false,
    replyShown: unread || (tab !== undefined && lastRole(tab) === 'assistant'),
    stopped: tab !== undefined && latestTurnStopped([tab]),
    unread,
  };
}
