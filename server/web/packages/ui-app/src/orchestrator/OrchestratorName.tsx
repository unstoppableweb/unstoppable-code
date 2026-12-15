'use client';

import type { JSX } from 'react';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  ORCHESTRATOR_LABEL,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import { useBotIdentity } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

/**
 * The Orchestrator's name where a surface names it (CAN-10062): the name
 * the person gave it, from the Bot identity directory, else "Orchestrator".
 * No directory (Bots off, or not read yet) names it "Orchestrator".
 */
export function useOrchestratorName(): string {
  return orchestratorDisplayName(useBotIdentity(APP_ADVISOR_BOT_ID)?.name);
}

/**
 * The Orchestrator's name as text. A name the person gave it is their text,
 * so session replay masks it.
 */
export function OrchestratorName(): JSX.Element {
  const name = useOrchestratorName();
  return name === ORCHESTRATOR_LABEL ? (
    <>{name}</>
  ) : (
    <span className={REPLAY_MASK_CLASS}>{name}</span>
  );
}
