'use client';

import type { JSX, ReactNode } from 'react';
import type { CostViewProblem } from '@canopy/app-state/cost';
import {
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  Notice,
  NoticeButton,
  Skeleton,
} from '@canopy/ui-shared/components';

export function costProblemMessage(problem: CostViewProblem): string {
  if (problem.kind === 'unavailable') {
    switch (problem.reason) {
      case 'no_scope':
        return 'This entry no longer exists.';
      case 'not_served':
        return "This cost view isn't available here yet.";
      case 'runtime_unavailable':
        return 'Cost is not available right now. Try again in a moment.';
    }
  }
  if (problem.reason === 'NOT_FOUND') return 'No cost is recorded for it yet.';
  return problem.message.length > 0 ? problem.message : 'Try again.';
}

export function costRefreshFailureReason(
  problem: CostViewProblem | null,
): string | null {
  return problem === null ? null : costProblemMessage(problem);
}

export interface CostViewFrameProps<Value> {
  readonly value: Value | null;
  readonly status: 'idle' | 'loading' | 'ready' | 'problem';
  readonly problem: CostViewProblem | null;
  readonly onRetry: () => void;
  readonly children: (value: Value) => ReactNode;
  readonly loadingSample?: Value;
  readonly testId?: string;
}

export function CostViewFrame<Value>({
  value,
  status,
  problem,
  onRetry,
  children,
  loadingSample,
  testId = 'cost-view',
}: CostViewFrameProps<Value>): JSX.Element {
  if (value !== null) return <>{children(value)}</>;
  if (status === 'problem' && problem !== null) {
    return (
      <div className="p-3" data-testid={`${testId}-problem`}>
        <Notice
          intent="attention"
          title="Couldn't load cost."
          {...(problem.kind === 'unavailable' && problem.reason === 'not_served'
            ? {}
            : {
                actions: (
                  <NoticeButton onClick={onRetry}>Try again</NoticeButton>
                ),
              })}
        >
          {costProblemMessage(problem)}
        </Notice>
      </div>
    );
  }
  if (loadingSample !== undefined) {
    return (
      <DelayedLoadingPlaceholder slowNote="Still loading cost…">
        <Skeleton loading label="Loading cost" testId={`${testId}-loading`}>
          {children(loadingSample)}
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  }
  return (
    <div data-testid={`${testId}-loading`}>
      <DelayedLoadingPlaceholder slowNote="Still loading cost…">
        <CenteredLoadingSpinner spacing="section" />
      </DelayedLoadingPlaceholder>
    </div>
  );
}
