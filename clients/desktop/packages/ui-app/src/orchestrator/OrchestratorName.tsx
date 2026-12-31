'use client';

import type { JSX } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  ORCHESTRATOR_LABEL,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import { useBotIdentity } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export function useOrchestratorName(): string {
  return orchestratorDisplayName(useBotIdentity(APP_ADVISOR_BOT_ID)?.name);
}

export function OrchestratorName(): JSX.Element {
  const name = useOrchestratorName();
  return name === ORCHESTRATOR_LABEL ? (
    <>{name}</>
  ) : (
    <span className={REPLAY_MASK_CLASS}>{name}</span>
  );
}
