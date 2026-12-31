'use client';

import type { ComponentProps, JSX, ReactNode } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotGlyph, useBotIdentity } from '@canopy/ui-shared/components';

export interface OrchestratorGlyphProps {
  readonly fallback: ReactNode;
  readonly size: NonNullable<ComponentProps<typeof BotGlyph>['size']>;
  readonly running?: boolean;
}

export function OrchestratorGlyph({
  fallback,
  size,
  running = false,
}: OrchestratorGlyphProps): JSX.Element {
  const identity = useBotIdentity(APP_ADVISOR_BOT_ID);
  if (running || identity === null || identity.glyph.kind === 'default')
    return <>{fallback}</>;
  return <BotGlyph value={identity.glyph} size={size} />;
}
