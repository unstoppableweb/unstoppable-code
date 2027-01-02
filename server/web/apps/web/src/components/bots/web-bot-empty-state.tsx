'use client';

import type { JSX } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BotEmptyState } from '@canopy/ui-app/bots';
import { BotGlyph } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export function WebBotEmptyState({
  bot,
}: {
  readonly bot: BotRecord;
}): JSX.Element {
  return (
    <BotEmptyState
      avatar={
        <BotGlyph value={bot.glyph} botId={bot.botId} size="xl" standIn />
      }
      name={<span className={REPLAY_MASK_CLASS}>{bot.name}</span>}
      isDefault={false}
      description={bot.description ?? null}
    />
  );
}
