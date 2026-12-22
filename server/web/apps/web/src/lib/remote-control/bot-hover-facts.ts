/**
 * The facts a web Bots rail row's hover card shows (CAN-10656), from what the
 * controlled computer sends the browser. A line the browser can't know is
 * left out, never guessed: the direct client sends no turn start, no reply
 * times, no watcher counts and no task monitors, and it reports the Bot's
 * Primary chat as read, so neither those lines nor an unread count show here.
 */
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

/** How long one Bot's chat list serves later openings of its card. */
export const BOT_HOVER_CHATS_TTL_MS = 20_000;

interface CachedRead {
  readonly at: number;
  readonly read: Promise<BotHoverChatList>;
}

// The shell's client outlives a computer switch, so the computer is in the
// key as well: one computer's Bots never answer for another's.
const cache = new WeakMap<CanopyClient, Map<string, CachedRead>>();

/**
 * The Bot's chat list, shared by every opening of its card for a while:
 * the read costs one call per Work Entry on the computer. A failed read is
 * forgotten at once, so the next opening asks again.
 */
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
  // The Orchestrator's list is read as the Bot page reads it: no Bot named.
  // A malformed Bot ID is never read as the Orchestrator.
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

/**
 * The card's facts from a chat list (`undefined` while it is read, `null`
 * when it couldn't be) and a schedules reply (same convention).
 */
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
  // Idle only from a whole list: one cut at the cap may hide a running chat.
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
