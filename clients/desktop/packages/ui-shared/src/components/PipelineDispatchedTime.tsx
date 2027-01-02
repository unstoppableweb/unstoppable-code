import type { ReactElement } from 'react';
import { formatRelativeTime } from '../lib/format-relative-time';
import {
  formatTimingTimestamp,
  parseIsoToEpoch,
} from '../lib/pipeline-timing-display';
import { Tooltip } from '../primitives/Tooltip';

export interface PipelineDispatchedTimeProps {
  readonly startedAt: string | undefined;
  readonly variant?: 'row' | 'menu';
  readonly now?: number;
  readonly testId?: string;
}

export function PipelineDispatchedTime({
  startedAt,
  variant = 'row',
  now,
  testId,
}: PipelineDispatchedTimeProps): ReactElement | null {
  if (startedAt === undefined || parseIsoToEpoch(startedAt) === null) {
    return null;
  }
  return (
    <Tooltip
      label={formatTimingTimestamp(startedAt)}
      className={variant === 'menu' ? 'ml-auto' : undefined}
    >
      <time
        dateTime={startedAt}
        className={
          variant === 'menu'
            ? 'pl-4 text-xs fg-secondary'
            : 'text-xs fg-tertiary'
        }
        data-testid={testId}
      >
        Dispatched {formatRelativeTime(startedAt, now)}
      </time>
    </Tooltip>
  );
}
