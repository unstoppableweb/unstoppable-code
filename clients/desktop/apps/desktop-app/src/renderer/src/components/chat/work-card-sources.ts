/**
 * What the inline work card (CAN-8874) reads beyond this renderer's stores.
 *
 * The cards are mounted in the Orchestrator view (`app-advisor.html`: the
 * docked Bot page and the Bot window), which never loads the projects
 * store; only the main window's App does. There the card reads the saved
 * projects once (`loadProjects`, read-only, as `useBotPinProjects` does) for
 * a project's name and type and a worktree's branch and name.
 *
 * A code project's chat has no Work Entry, so its turn state comes from
 * main's session registry (`chat.activeSessions`: `activeChatIds` holds a
 * chat with a running turn or a queued message) and, once no turn runs, its
 * persisted tab (`chat.loadTabs`: `unread` and the transcript's last role).
 */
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
/** The last saved projects read, so a card mounted again reads nothing. */
let lastRead: readonly SidebarItem[] = [];

/**
 * The saved projects, shared by the cards that mount together. `fresh`
 * starts a new read rather than joining one that began earlier, for a card
 * whose project or worktree the earlier read did not have yet.
 */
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

/** Whether a code project has the worktree; a Cowork project has none. */
function hasWorktree(project: SidebarItem, worktreeId: string): boolean {
  return (
    !('worktrees' in project) ||
    project.worktrees.some((candidate) => candidate.uuid === worktreeId)
  );
}

/**
 * The card's project: from the projects store once it is loaded (the main
 * window), else from the saved projects: the last read when it has them,
 * or one read. `worktreeId` names a worktree the card shows (its branch or
 * name); a read that misses the project or that worktree is repeated once,
 * fresh, since the work may have been saved after a read another card
 * started.
 */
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

/** What one read of a code project chat's turn state found. */
export interface ChatTurnRead {
  /** A turn runs, or a message waits for one. */
  readonly active: boolean;
  /** The persisted tab shows a reply: unread, or an assistant row last. */
  readonly replyShown: boolean;
  /** The latest turn was stopped, not finished (CAN-10389). */
  readonly stopped?: boolean;
  readonly unread: boolean;
}

/**
 * How a tab's latest turn ended, from main's own record (`turnEnds`, or
 * `unacceptedTurnEnds` for a turn no provider accepted), keyed by the last
 * user message. Null when that turn has no record: never guessed from an
 * older turn, since main drops completed ends before cancelled ones.
 */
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
  // A tab served without its rows: the last recorded end, but only one no
  // older than the transcript's last message, so a later turn whose
  // completed end was dropped never reads as an old stop.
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

/**
 * Whether a task's latest turn, across its chats, was stopped: the chat
 * whose latest turn ended last decides (CAN-10389). Another chat's end counts
 * only if it is no older than the newest message in any chat, so a later
 * turn whose completed end main dropped never reads as an older stop.
 */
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

/**
 * Whether a Bot or Cowork Task's latest turn was stopped, read once no turn
 * runs: its Work Entry's chats, as a code chat's are.
 */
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
    // The rest of the card's read stands; it never reads Stopped on a
    // failed read.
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

/**
 * One read of a code project chat's turn state. The tab is read only while
 * no turn runs, since a running turn already decides the status.
 */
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
