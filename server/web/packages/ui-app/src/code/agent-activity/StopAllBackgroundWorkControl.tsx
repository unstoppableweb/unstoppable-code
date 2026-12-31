'use client';

import type { JSX } from 'react';
import { StopAllConfirmControl } from './StopAllConfirmControl';

const BACKGROUND_WORK_STOP_ALL_LABEL = 'Stop all background work';

function backgroundWorkStopAllPrompt(count: number): string {
  return `Stop ${count} background ${count === 1 ? 'task' : 'tasks'}?`;
}

export interface StopAllBackgroundWorkControlProps {
  readonly liveTaskIds: readonly string[];
  readonly onStopAll: () => Promise<boolean>;
  readonly appearance?: 'default' | 'section';
  readonly testId?: string;
}

export function StopAllBackgroundWorkControl({
  liveTaskIds,
  onStopAll,
  appearance = 'default',
  testId = 'background-tray-stop-all-work',
}: StopAllBackgroundWorkControlProps): JSX.Element | null {
  return (
    <StopAllConfirmControl
      liveIds={liveTaskIds}
      onStopAll={onStopAll}
      label={BACKGROUND_WORK_STOP_ALL_LABEL}
      accessibleLabel={BACKGROUND_WORK_STOP_ALL_LABEL}
      prompt={backgroundWorkStopAllPrompt}
      appearance={appearance}
      message="This stops every background task in this chat."
      testId={testId}
    />
  );
}
