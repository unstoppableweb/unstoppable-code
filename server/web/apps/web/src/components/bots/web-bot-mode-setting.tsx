'use client';

import { useState, type JSX } from 'react';
import type { BotModeRead } from '@canopy/app-core';
import {
  BotModeReadOnlySetting,
  type BotModeSettingLayout,
} from '@canopy/ui-app/bots';
import { useWebBotRead } from './use-web-bot-read';

export interface WebBotModeSettingProps {
  readonly read: (botId: string) => Promise<BotModeRead | null>;
  readonly botId: string;
  readonly layout: BotModeSettingLayout;
}

export function WebBotModeSetting({
  read,
  botId,
  layout,
}: WebBotModeSettingProps): JSX.Element | null {
  const { reply, retry } = useWebBotRead(read, botId);
  const [retried, setRetried] = useState(false);
  if (reply === undefined && !retried) return null;
  if (reply?.status === 'off' || reply?.status === 'unsupported') return null;
  return (
    <BotModeReadOnlySetting
      layout={layout}
      view={reply?.status === 'ok' ? reply.botMode : null}
      loadFailed={reply !== undefined}
      onRetry={(): void => {
        setRetried(true);
        retry();
      }}
    />
  );
}
