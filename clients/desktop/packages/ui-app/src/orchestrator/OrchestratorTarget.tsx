'use client';

import { useMemo } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { orchestratorDisplayName } from '@canopy/protocol/ui-labels';
import { useBotIdentity, type BotTarget } from '@canopy/ui-shared/components';

export function useOrchestratorTarget(): BotTarget | null {
  const identity = useBotIdentity(APP_ADVISOR_BOT_ID);
  return useMemo(
    (): BotTarget | null =>
      identity === null || !identity.live
        ? null
        : {
            name: orchestratorDisplayName(identity.name),
            glyph: identity.glyph,
            botId: identity.botId,
          },
    [identity],
  );
}
