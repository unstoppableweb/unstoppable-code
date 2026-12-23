import type { JSX } from 'react';
import { ErrorBanner } from '@canopy/ui-shared/components';
import type { StepLogReadFailure } from '@/stores/pipelineStepLogStore';

/** A live step log that never loaded, above whatever output arrived since. */
export function StepLogReadError({
  failure,
}: {
  failure: StepLogReadFailure;
}): JSX.Element {
  return (
    <ErrorBanner
      error="Couldn't load this log."
      errorSource="pipeline.stepLog"
      onRetry={failure.retry}
      retrying={failure.retrying}
      blockMessageFromReplay={false}
    />
  );
}
