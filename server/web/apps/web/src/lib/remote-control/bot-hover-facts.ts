import type {
  BotSchedulesRead,
  CanopyClient,
  QueryMap,
} from '@canopy/app-core';
import type { BotHoverCardFacts } from '@canopy/ui-shared/components';
import { APP_ADVISOR_CHATS_MAX_ENTRIES } from '@canopy/ipc-canopy-client';
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import { botUpcomingRuns } from '@canopy/ui-app/bots';

export type BotHoverChatList = QueryMap['appAdvisor.chats']['result'];

export const BOT_HOVER_CHATS_TTL_MS = 20_000;

interface CachedRead {
  readonly at: number;
  readonly read: Promise<BotHoverChatList>;
}

const cache = new WeakMap<CanopyClient, Map<string, CachedRead>>();

export function readBotHoverChats(
  client: CanopyClient,
  authorityId: string,
  botId: string,
  now: number = Date.now(),
): Promise<BotHoverChatList> {
  const reads = cache.get(client) ?? new Map<string, CachedRead>();
  cache.set(client, reads);
  const key = `${authorityId}\0${botId}`;
  const cached = reads.get(key);
  if (cached !== undefined && now - cached.at < BOT_HOVER_CHATS_TTL_MS)
    return cached.read;
  const args =
    botId === APP_ADVISOR_BOT_ID ? {} : isBotId(botId) ? { botId } : null;
  if (args === null) return Promise.reject(new Error('Not a Bot ID'));
  const read = client.query('appAdvisor.chats', args);
  const entry: CachedRead = { at: now, read };
  reads.set(key, entry);
  read.catch(() => {
    if (reads.get(key) === entry) reads.delete(key);
  });
  return read;
}

export function webBotHoverFacts({
  chats: list,
  schedules,
  formatWhen,
}: {
  readonly chats: BotHoverChatList | null | undefined;
  readonly schedules: BotSchedulesRead | null | undefined;
  readonly formatWhen: (at: number, timeZone: string) => string;
}): BotHoverCardFacts {
  const chats = list?.chats ?? [];
  const running = chats.find((chat) => chat.turnActive === true);
  const title = running?.title.trim();
  const complete =
    list !== null &&
    list !== undefined &&
    list.workEntries !== undefined &&
    list.workEntries.length < APP_ADVISOR_CHATS_MAX_ENTRIES &&
    chats.every((chat) => chat.turnActive === false);
  const working = running !== undefined ? true : complete ? false : null;
  const ok = schedules?.status === 'ok' ? schedules : null;
  const upcoming =
    ok === null ? [] : botUpcomingRuns({ status: 'ok', rows: ok.rows });
  const next = upcoming[0];
  return {
    working,
    ...(title ? { workingTitle: title } : {}),
    unreadCount: 0,
    needsYou: chats.some((chat) =>
      (chat.pendingQuestions ?? []).some((question) => !question.answered),
    ),
    tasks: [],
    ...(next === undefined || ok === null
      ? {}
      : {
          nextRun: {
            name: next.name,
            when: formatWhen(Date.parse(next.nextRunAt), ok.timeZone),
          },
        }),
    scheduleCount: upcoming.length,
    watcherCount: 0,
  };
}
