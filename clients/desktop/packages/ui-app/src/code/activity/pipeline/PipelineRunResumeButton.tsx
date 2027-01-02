'use client';

import type { JSX } from 'react';
import {
  ExecutionActionButton,
  NoticeButton,
  PauseResumeIcon,
} from '@canopy/ui-shared/components';

export function PipelineRunResumeButton({
  placement,
  resuming,
  disabled = false,
  onResume,
}: {
  readonly placement: 'actions' | 'notice';
  readonly resuming: boolean;
  readonly disabled?: boolean;
  readonly onResume: () => void;
}): JSX.Element {
  if (placement === 'notice')
    return (
      <NoticeButton
        variant="primary"
        data-testid="pause-formless-resume"
        disabled={disabled || resuming}
        onClick={(): void => onResume()}
      >
        {resuming ? 'Resuming…' : 'Resume run'}
      </NoticeButton>
    );
  return (
    <ExecutionActionButton
      label={resuming ? 'Resuming…' : 'Resume'}
      icon={<PauseResumeIcon paused />}
      ariaLabel="Resume run"
      variant="warning"
      disabled={disabled || resuming}
      stopKeyDownPropagation={false}
      dataTestId="pipeline-run-detail-resume"
      onClick={onResume}
    />
  );
}
