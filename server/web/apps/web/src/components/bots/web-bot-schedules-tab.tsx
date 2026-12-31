'use client';

import type { JSX } from 'react';
import type { BotSchedulesRead } from '@canopy/app-core';
import {
  BOT_SCHEDULES_COPY,
  BotSchedulesPanel,
  type BotSchedulesState,
} from '@canopy/ui-app/bots';
import { Notice } from '@canopy/ui-shared/components';
import { useMinuteClock } from '@canopy/ui-shared/lib/useMinuteClock';
import { useWebBotRead } from './use-web-bot-read';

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
  const { reply, retry } = useWebBotRead(read, botId);
  const now = useMinuteClock();
  if (reply?.status === 'unsupported')
    return (
      <Notice intent="neutral" data-testid="bot-settings-schedules-unsupported">
        {BOT_SCHEDULES_COPY.readOnly.unsupported}
      </Notice>
    );
  return (
    <BotSchedulesPanel
      schedules={webBotSchedulesState(reply)}
      timeZone={reply?.status === 'ok' ? reply.timeZone : ''}
      now={now}
      onRetry={retry}
      testIdPrefix="bot-settings"
    />
  );
}
