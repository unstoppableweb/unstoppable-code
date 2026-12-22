'use client';

/**
 * A web Bots rail row's hover card (CAN-10656): the shared card, fed from the
 * controlled computer's Bot chat list and schedules. The card mounts this
 * only while it is open, so the reads run on hover.
 */
import { useCallback, useEffect, useState, type JSX } from 'react';
import type { BotSchedulesRead, CanopyClient } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BotGlyph, BotHoverCardBody } from '@canopy/ui-shared/components';
import { useMinuteClock } from '@canopy/ui-shared/lib/useMinuteClock';
import { formatNextRun } from '@canopy/ui-app/workflows';
import {
  readBotHoverChats,
  webBotHoverFacts,
  type BotHoverChatList,
} from '@/lib/remote-control/bot-hover-facts';

interface Shown {
  /** The opening these replies belong to. */
  readonly key: string;
  readonly chats?: BotHoverChatList | null;
  readonly schedules?: BotSchedulesRead | null;
}

export function WebBotHoverPreview({
  bot,
  client,
  authorityId,
  readSchedules,
}: {
  bot: BotRecord;
  client: CanopyClient;
  /** The controlled computer: its Bots answer only for it. */
  authorityId: string;
  /** The computer's schedules read; absent when it serves none. */
  readSchedules:
    | ((botId: string) => Promise<BotSchedulesRead | null>)
    | undefined;
}): JSX.Element {
  const botId = bot.botId;
  const key = `${authorityId}\0${botId}`;
  const [shown, setShown] = useState<Shown>({ key });
  useEffect(() => {
    let cancelled = false;
    const keep = (change: Omit<Shown, 'key'>): void => {
      if (cancelled) return;
      setShown((current) =>
        current.key === key ? { ...current, ...change } : { key, ...change },
      );
    };
    readBotHoverChats(client, authorityId, botId).then(
      (chats) => keep({ chats }),
      () => keep({ chats: null }),
    );
    if (readSchedules !== undefined)
      readSchedules(botId).then(
        (schedules) => keep({ schedules }),
        () => keep({ schedules: null }),
      );
    return (): void => {
      cancelled = true;
    };
  }, [client, authorityId, botId, key, readSchedules]);
  const current = shown.key === key ? shown : { key };
  const now = useMinuteClock();
  const formatWhen = useCallback(
    (at: number, timeZone: string): string =>
      formatNextRun(at, now, undefined, timeZone),
    [now],
  );
  return (
    <BotHoverCardBody
      name={bot.name}
      glyph={<BotGlyph value={bot.glyph} size="xs" emojiTile={false} />}
      facts={webBotHoverFacts({
        chats: current.chats,
        schedules: readSchedules === undefined ? null : current.schedules,
        formatWhen,
      })}
    />
  );
}
