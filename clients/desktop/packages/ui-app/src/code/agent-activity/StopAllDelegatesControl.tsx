'use client';

import type { JSX } from 'react';
import {
  AGENT_ACTIVITY_STOP_ALL_LABEL,
  agentActivityStopAllPrompt,
} from '@canopy/ui-shared/components';
import { StopAllConfirmControl } from './StopAllConfirmControl';

export interface StopAllDelegatesControlProps {
  liveDelegationIds: readonly string[];
  onStopAll: () => Promise<boolean>;
  label?: string;
  appearance?: 'default' | 'section';
  testId?: string;
}

export function StopAllDelegatesControl({
  liveDelegationIds,
  onStopAll,
  label = AGENT_ACTIVITY_STOP_ALL_LABEL,
  appearance = 'default',
  testId = 'agent-activity-stop-all',
}: StopAllDelegatesControlProps): JSX.Element | null {
  return (
    <StopAllConfirmControl
      liveIds={liveDelegationIds}
      onStopAll={onStopAll}
      label={label}
      accessibleLabel={AGENT_ACTIVITY_STOP_ALL_LABEL}
      prompt={agentActivityStopAllPrompt}
      appearance={appearance}
      message="This stops the helper agents and any tasks they started."
      testId={testId}
    />
  );
}
