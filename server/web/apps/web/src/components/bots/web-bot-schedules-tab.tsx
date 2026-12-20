'use client';

/**
 * A custom Bot's Schedules tab in web Remote Control's read-only Bot settings
 * (CAN-10513): the shared `BotSchedulesPanel`, read-only, over the paired
 * computer's `bots:schedules:read` (CAN-10512). Times are in the computer's
 * zone, which the read names. It reads when it opens, when the window gets
 * focus again and on Retry; nothing is kept between openings, and nothing
 * here changes a schedule.
 */
import { useEffect, useState, type JSX } from 'react';
import type { BotSchedulesRead } from '@canopy/app-core';
import {
  BOT_SCHEDULES_COPY,
  BotSchedulesPanel,
  type BotSchedulesState,
} from '@canopy/ui-app/bots';
import { Notice } from '@canopy/ui-shared/components';
import { useMinuteClock } from '@canopy/ui-shared/lib/useMinuteClock';

/** `undefined` while the read for `botId` is pending. */
export function useWebBotSchedules(
  read: (botId: string) => Promise<BotSchedulesRead | null>,
  botId: string,
): {
  readonly reply: BotSchedulesRead | null | undefined;
  readonly retry: () => void;
} {
  const [shown, setShown] = useState<{
    readonly botId: string;
    readonly reply: BotSchedulesRead | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void read(botId).then((reply) => {
      if (!cancelled) setShown({ botId, reply });
    });
    return (): void => {
      cancelled = true;
    };
  }, [read, botId, attempt]);
  useEffect(() => {
    const readAgain = (): void => setAttempt((current) => current + 1);
    window.addEventListener('focus', readAgain);
    return (): void => window.removeEventListener('focus', readAgain);
  }, []);
  return {
    reply: shown?.botId === botId ? shown.reply : undefined,
    retry: (): void => {
      setShown(null);
      setAttempt((current) => current + 1);
    },
  };
}

/** The panel's state for a reply; `undefined` is a read in flight. */
export function webBotSchedulesState(
  reply: BotSchedulesRead | null | undefined,
): BotSchedulesState {
  if (reply === undefined) return { status: 'loading' };
  if (reply === null) return { status: 'unreadable' };
  switch (reply.status) {
    case 'ok':
      return { status: 'ok', rows: reply.rows };
    case 'off':
      return { status: 'off' };
    case 'unreadable':
    case 'unsupported':
      return { status: 'unreadable' };
  }
}

export interface WebBotSchedulesTabProps {
  readonly read: (botId: string) => Promise<BotSchedulesRead | null>;
  readonly botId: string;
}

export function WebBotSchedulesTab({
  read,
  botId,
}: WebBotSchedulesTabProps): JSX.Element {
  const { reply, retry } = useWebBotSchedules(read, botId);
  const now = useMinuteClock();
  if (reply?.status === 'unsupported')
    return (
      <Notice intent="neutral" data-testid="bot-settings-schedules-unsupported">
        {BOT_SCHEDULES_COPY.readOnly.unsupported}
      </Notice>
    );
  return (
    <BotSchedulesPanel
      mode="read-only"
      schedules={webBotSchedulesState(reply)}
      // Only an answer names the computer's zone; the panel names times only
      // then.
      timeZone={reply?.status === 'ok' ? reply.timeZone : ''}
      now={now}
      onRetry={retry}
      testIdPrefix="bot-settings"
    />
  );
}
