'use client';

import type { JSX } from 'react';
import type { EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  botModeLabel,
  botModeSourceCopy,
  type BotModeOrgScope,
} from './bot-mode-copy';
import { BotModeGlyph } from './BotModeChoices';

export function BotModeInForce({
  effective,
  org,
}: {
  readonly effective: Pick<
    EffectiveBotMode,
    'mode' | 'source' | 'cappedByOrg' | 'unconfirmed'
  >;
  readonly org: BotModeOrgScope | null;
}): JSX.Element {
  return (
    <span
      className="flex items-center gap-1 text-xs fg-tertiary"
      data-testid="bot-mode-effective"
    >
      Now
      <BotModeGlyph mode={effective.mode} size="sm" />
      <span className="fg-secondary">{botModeLabel(effective.mode)}</span>
      <span>· {botModeSourceCopy(effective, org)}</span>
    </span>
  );
}
