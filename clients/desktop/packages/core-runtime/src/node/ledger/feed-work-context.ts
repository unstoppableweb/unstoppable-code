import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type { LedgerActorDirectory, LedgerLiveChat } from './actor-directory';
import type {
  LedgerFeedLocalScope,
  LedgerFeedWorkContext,
  LedgerFeedWorkContextReader,
} from './feed-service';

/*
 * The Feed's work-row context on core-daemon (CAN-9905 LG-4): project and
 * task names and live chats from main over the host channel, actor labels
 * and hosts from the daemon's own actor directory.
 */

export interface LedgerFeedWorkContextSources {
  readonly workNames: (container: LedgerContainer) => Promise<{
    readonly projectName: string | null;
    readonly taskName: string | null;
  }>;
  readonly liveChats: (
    container: LedgerContainer,
  ) => Promise<readonly LedgerLiveChat[]>;
}

function activityTime(chat: {
  readonly lastActivityAt?: string;
  readonly createdAt: string | null;
}): number | null {
  const value = chat.lastActivityAt ?? chat.createdAt;
  if (value === null) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

async function mostRecentTaskChatId(
  scope: LedgerFeedLocalScope,
  liveChats: LedgerFeedWorkContextSources['liveChats'],
): Promise<string | null> {
  const chats = await liveChats(scope.container).catch((): [] => []);
  let mostRecent: {
    readonly chatId: string;
    readonly activity: number;
  } | null = null;
  for (const chat of chats) {
    const activity = activityTime(chat);
    if (
      activity !== null &&
      (mostRecent === null || activity > mostRecent.activity)
    ) {
      mostRecent = { chatId: chat.chatId, activity };
    }
  }
  return mostRecent?.chatId ?? null;
}

/**
 * Resolves the main-process registry names and this-device actor metadata for
 * Feed work rows. Names use the workspace index, worktree registry or
 * Work Entry registry; chat recency uses the persisted tab's last message
 * time, falling back to creation time for an empty chat. A chat owner gets its
 * own live chat as the Message target; non-chat owners use the most recently
 * active live chat in the task scope, or null when there is no such chat.
 */
export function createLedgerFeedWorkContextReader(
  actors: Pick<LedgerActorDirectory, 'workViewFor'>,
  sources: LedgerFeedWorkContextSources,
): LedgerFeedWorkContextReader {
  return async (
    scope: LedgerFeedLocalScope,
    actorIds: readonly string[],
  ): Promise<LedgerFeedWorkContext> => {
    const [names, mostRecentChatId, actorView] = await Promise.all([
      sources
        .workNames(scope.container)
        .catch(() => ({ projectName: null, taskName: null })),
      mostRecentTaskChatId(scope, sources.liveChats),
      actors.workViewFor(scope, actorIds),
    ]);
    return {
      ...names,
      mostRecentChatId,
      actors: actorView.actors,
      actorHosts: actorView.actorHosts,
    };
  };
}
