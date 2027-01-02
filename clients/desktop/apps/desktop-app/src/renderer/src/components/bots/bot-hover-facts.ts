import type { BotRowStatus } from '@canopy/ui-app/bots';
import type { BotMonitor } from '@canopy/protocol/canopy-core/core';
import type { AppAdvisorWatcherSummary } from '@canopy/desktop-shared/types';
import type {
  BotHoverCardFacts,
  BotHoverCardTask,
} from '@canopy/ui-shared/components';
import type { WorktreePrStatus } from '@canopy/desktop-shared/types/github';
import type { ChatSidebarWorktree } from '@/stores/chatSidebarStore';
import type { WorktreeChatState } from '@/stores/chat/types';
import { deriveDesktopPrBadgeStatus } from '../worktree/worktreePrBadge';

export interface BotChatFacts {
  readonly workingTitle?: string;
  readonly workingSince?: number;
  readonly lastReplyAt?: number;
}

function inBot(key: string, projectId: string): boolean {
  return key.startsWith(`${projectId}/`);
}

function runningTurnStart(
  messages: WorktreeChatState['tabs'][number]['messages'],
): number | undefined {
  let repliesAfter = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user')
      return repliesAfter <= 1 ? message.timestamp : undefined;
    if (message?.role === 'assistant') repliesAfter += 1;
  }
  return undefined;
}

function lastReply(
  messages: WorktreeChatState['tabs'][number]['messages'],
): number | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'assistant') return message.timestamp;
  }
  return undefined;
}

export function botChatFacts(
  worktreeChats: Readonly<Record<string, WorktreeChatState>>,
  projectId: string,
): BotChatFacts {
  let working: { title?: string; since?: number } | undefined;
  let lastReplyAt: number | undefined;
  for (const [key, chats] of Object.entries(worktreeChats)) {
    if (!inBot(key, projectId)) continue;
    for (const tab of chats.tabs) {
      const reply = lastReply(tab.messages);
      if (
        reply !== undefined &&
        (lastReplyAt === undefined || reply > lastReplyAt)
      )
        lastReplyAt = reply;
      if (tab.status !== 'streaming' || working !== undefined) continue;
      const title = tab.title?.trim();
      const since = runningTurnStart(tab.messages);
      working = {
        ...(title ? { title } : {}),
        ...(since === undefined ? {} : { since }),
      };
    }
  }
  return {
    ...(working?.title === undefined ? {} : { workingTitle: working.title }),
    ...(working?.since === undefined ? {} : { workingSince: working.since }),
    ...(lastReplyAt === undefined ? {} : { lastReplyAt }),
  };
}

export function botUnreadCount(
  worktrees: Readonly<Record<string, ChatSidebarWorktree>>,
  projectId: string,
): number {
  let count = 0;
  for (const [key, worktree] of Object.entries(worktrees)) {
    if (!inBot(key, projectId)) continue;
    for (const tab of worktree.tabs) if (tab.unread === true) count += 1;
  }
  return count;
}

export function botWatcherCount(
  watchers: readonly AppAdvisorWatcherSummary[],
  projectId: string,
): number {
  return watchers.filter(
    (watcher) =>
      watcher.destination.projectId === projectId &&
      watcher.status === 'active',
  ).length;
}

export function botHoverTasks(
  listing:
    | { readonly status: 'off' }
    | { readonly status: 'failed' }
    | { readonly status: 'ready'; readonly monitors: readonly BotMonitor[] },
  prStatuses: Readonly<Record<string, WorktreePrStatus | null | undefined>>,
): readonly BotHoverCardTask[] | null {
  if (listing.status === 'failed') return null;
  if (listing.status !== 'ready') return [];
  return [...listing.monitors]
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    .map((monitor): BotHoverCardTask => {
      const id = `${monitor.projectId}/${monitor.taskId}`;
      const pr = deriveDesktopPrBadgeStatus(prStatuses[id], false);
      return {
        id,
        title: monitor.title?.trim() || 'Untitled task',
        ...(pr === undefined ? {} : { pr }),
      };
    });
}

export function botHoverFacts({
  status,
  chat,
  unreadCount,
  tasks,
  upcoming,
  formatWhen,
  watcherCount,
}: {
  readonly status: BotRowStatus | undefined;
  readonly chat: BotChatFacts;
  readonly unreadCount: number;
  readonly tasks: readonly BotHoverCardTask[] | null;
  readonly upcoming: readonly { name: string; nextRunAt: string }[];
  readonly formatWhen: (at: number) => string;
  readonly watcherCount: number;
}): BotHoverCardFacts {
  const working = status?.working === true;
  const next = upcoming[0];
  return {
    working,
    ...(working ? chat : {}),
    ...(chat.lastReplyAt === undefined
      ? {}
      : { lastReplyAt: chat.lastReplyAt }),
    unreadCount: Math.max(unreadCount, status?.hasUnread === true ? 1 : 0),
    needsYou: status?.hasPendingQuestion === true,
    tasks,
    ...(next === undefined
      ? {}
      : {
          nextRun: {
            name: next.name,
            when: formatWhen(Date.parse(next.nextRunAt)),
          },
        }),
    scheduleCount: upcoming.length,
    watcherCount,
  };
}
