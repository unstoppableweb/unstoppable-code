'use client';

import type { JSX, ReactElement } from 'react';
import {
  ProgressChecklist,
  HoverCard,
  useInActivityCard,
  type ProgressChecklistBadge,
  type ProgressChecklistStep,
  type HoverCardTriggerProps,
} from '@canopy/ui-shared/components';

export interface PullRequestProgressModel {
  readonly steps: ProgressChecklistStep[];
  readonly error?: string;
  readonly badge: ProgressChecklistBadge;
}

export const COMMIT_PUSH_PHASE_LABELS = {
  pulling: 'Pulling',
  generating_message: 'Generating message',
  staging: 'Staging',
  committing: 'Committing',
  pushing: 'Pushing',
  done: 'Done',
  error: 'Error',
} as const;

export interface PullRequestProgressTooltipProps {
  readonly model: PullRequestProgressModel | null;
  readonly suppressed?: boolean;
  readonly dataTestId?: string;
  readonly children: ReactElement<HoverCardTriggerProps>;
}

export function PullRequestProgressTooltip({
  model,
  suppressed = false,
  dataTestId,
  children,
}: PullRequestProgressTooltipProps): JSX.Element {
  const inCard = useInActivityCard();
  return (
    <HoverCard
      triggerWrapperClassName={inCard ? 'w-full' : undefined}
      disabled={suppressed || model === null}
      dataTestId={dataTestId}
      content={
        model ? (
          <ProgressChecklist
            steps={model.steps}
            error={model.error}
            badge={model.badge}
          />
        ) : null
      }
    >
      {children}
    </HoverCard>
  );
}
