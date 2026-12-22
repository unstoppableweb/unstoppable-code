/**
 * The facts a sidebar Bot row's hover card shows (CAN-10633), derived from
 * the renderer stores the row already reads. Pure, so each rule lives here
 * once and the hooks in `DesktopBotHoverPreview` only select.
 */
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

/** What the Bot's chats loaded in this window say about its last turn. */
export interface BotChatFacts {
  /** The running chat's title. */
  readonly workingTitle?: string;
  /**
   * When the running chat's turn was asked for: its newest prompt, only
   * when that prompt started the running turn (no earlier reply after it).
   */
  readonly workingSince?: number;
  /** The newest reply across the Bot's chats. */
  readonly lastReplyAt?: number;
}

function inBot(key: string, projectId: string): boolean {
  return key.startsWith(`${projectId}/`);
}

/**
 * The running turn's prompt time. A turn a schedule, watcher or hook starts
 * may add no prompt; then the newest prompt is older than an earlier reply
 * and dates an older turn, so no time is given.
 */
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

/** The Bot's chats with a reply not yet seen. */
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

/** Active watchers whose replies go to one of the Bot's chats. */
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

/**
 * The tasks the Bot monitors, newest first, each with its pull request as
 * the worktree row shows it. `null` when the monitors couldn't be read;
 * none while the listing is off.
 */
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
    // The title and start describe a running turn only.
    ...(working ? chat : {}),
    ...(chat.lastReplyAt === undefined
      ? {}
      : { lastReplyAt: chat.lastReplyAt }),
    // The row's unread dot can come from a chat this window hasn't loaded.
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
