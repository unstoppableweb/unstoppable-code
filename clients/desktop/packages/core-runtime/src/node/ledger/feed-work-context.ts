import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import type { LedgerActorDirectory, LedgerLiveChat } from './actor-directory';
import type {
  LedgerFeedLocalScope,
  LedgerFeedWorkContext,
  LedgerFeedWorkContextReader,
} from './feed-service';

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
