import type { JSX } from 'react';
import { TurnResumeNotice } from '@canopy/ui-shared/components';

export interface StoppedTurnResumeNoticeProps {
  onResume: () => void;
  error?: string;
}

export function StoppedTurnResumeNotice({
  onResume,
  error,
}: StoppedTurnResumeNoticeProps): JSX.Element {
  return (
    <TurnResumeNotice
      title="Turn stopped"
      message="Resume to continue where the agent left off."
      resumeLabel="Resume"
      onResume={onResume}
      data-testid="stopped-turn-resume"
      {...(error ? { error } : {})}
    />
  );
}
