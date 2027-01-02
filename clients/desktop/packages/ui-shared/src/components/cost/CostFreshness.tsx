import { useEffect, useRef, useState, type JSX } from 'react';
import { RefreshButton } from '../RefreshButton';
import { Tooltip } from '../../primitives/Tooltip';
import { formatCostDay, formatCostUpdated } from './cost-format';

export interface CostFreshnessProps {
  readonly updatedAt: string | null;
  readonly now?: number;
  readonly refreshing?: boolean;
  readonly failureReason?: string | null;
  readonly sealedAt?: string;
  readonly onRefresh?: () => void;
  readonly completedRefreshes?: number;
  readonly testId?: string;
}

export function CostFreshness({
  updatedAt,
  now,
  refreshing = false,
  failureReason,
  sealedAt,
  onRefresh,
  completedRefreshes = 0,
  testId = 'cost-freshness',
}: CostFreshnessProps): JSX.Element {
  const [announcedRefresh, setAnnouncedRefresh] = useState<number | null>(null);
  const previousRefreshCount = useRef(completedRefreshes);

  useEffect(() => {
    if (completedRefreshes > previousRefreshCount.current) {
      setAnnouncedRefresh(completedRefreshes);
    }
    previousRefreshCount.current = completedRefreshes;
  }, [completedRefreshes]);

  let label: string | null;
  if (sealedAt !== undefined) {
    label = `Final as of ${formatCostDay(sealedAt) ?? sealedAt}`;
  } else if (failureReason !== undefined && failureReason !== null) {
    label = "Couldn't refresh";
  } else {
    label = formatCostUpdated(updatedAt, now ?? Date.now());
  }

  return (
    <div
      data-testid={testId}
      className="flex shrink-0 items-center gap-1 text-xs fg-tertiary"
    >
      {label !== null ? (
        failureReason !== undefined &&
        failureReason !== null &&
        sealedAt === undefined ? (
          <Tooltip label={failureReason} clamp={false}>
            <span
              data-testid={`${testId}-label`}
              className="text-xs fg-warning"
            >
              {label}
              <span className="sr-only">{`: ${failureReason}`}</span>
            </span>
          </Tooltip>
        ) : (
          <span data-testid={`${testId}-label`} className="text-xs fg-tertiary">
            {label}
          </span>
        )
      ) : null}
      {sealedAt === undefined && onRefresh !== undefined ? (
        <RefreshButton
          ariaLabel="Refresh cost"
          busy={refreshing}
          dataTestId="cost-refresh"
          onClick={onRefresh}
        />
      ) : null}
      {announcedRefresh !== null ? (
        <span
          key={announcedRefresh}
          role="status"
          aria-live="polite"
          className="sr-only"
        >
          Cost updated
        </span>
      ) : null}
    </div>
  );
}
