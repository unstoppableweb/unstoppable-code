'use client';

import { useMemo } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { orchestratorDisplayName } from '@canopy/protocol/ui-labels';
import { useBotIdentity, type BotTarget } from '@canopy/ui-shared/components';

/**
 * The Orchestrator as a composer target (CAN-10441): its current name and
 * avatar, from the Bot identity directory. `null` while Bots is off or the
 * registry is not read yet, so a target control then offers what it did
 * before. Only the Orchestrator is a target, never a custom Bot.
 */
export function useOrchestratorTarget(): BotTarget | null {
  const identity = useBotIdentity(APP_ADVISOR_BOT_ID);
  return useMemo(
    (): BotTarget | null =>
      identity === null || !identity.live
        ? null
        : {
            name: orchestratorDisplayName(identity.name),
            glyph: identity.glyph,
          },
    [identity],
  );
}
