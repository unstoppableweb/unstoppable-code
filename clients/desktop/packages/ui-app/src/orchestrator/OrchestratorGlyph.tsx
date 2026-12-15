'use client';

import type { ComponentProps, JSX, ReactNode } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotGlyph, useBotIdentity } from '@canopy/ui-shared/components';

export interface OrchestratorGlyphProps {
  /** The Orchestrator's own mark, as the surface draws it today. */
  readonly fallback: ReactNode;
  readonly size: NonNullable<ComponentProps<typeof BotGlyph>['size']>;
  /**
   * The Orchestrator is working. Surfaces that turn its mark while it works
   * (`RunningGlyph`) show the mark then, so an avatar never spins.
   */
  readonly running?: boolean;
}

/**
 * The Orchestrator's avatar where a surface names it (CAN-10020): the avatar
 * picked in its settings, from the Bot identity directory. The default mark,
 * or no directory (Bots off), keeps the surface's own `fallback`, so nothing
 * changes until an avatar is picked.
 */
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
