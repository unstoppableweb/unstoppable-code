import { useMemo, type JSX } from 'react';
import { TextLink, Stack } from '@canopy/ui-shared/components';
import { PullRequestCheckStatusMarker } from './PullRequestCheckStatusMarker';
import type {
  PullRequestSectionCheckDetail as CheckDetail,
  PullRequestSectionCheckStatus as CheckStatus,
} from '../activity/PullRequestSectionBody';

interface CheckDetailsListProps {
  readonly checkDetails: readonly CheckDetail[];
  readonly scrollable?: boolean;
  readonly scrollMaxHeightClassName?: string;
}

export function CheckDetailsList({
  checkDetails,
  scrollable = false,
  scrollMaxHeightClassName = 'max-h-70',
}: CheckDetailsListProps): JSX.Element {
  const sortedChecks = useMemo<CheckDetail[]>(() => {
    const priority: Record<CheckStatus, number> = {
      pending: 0,
      failing: 1,
      passing: 2,
      neutral: 3,
      none: 4,
    };
    return checkDetails
      .map((check, index) => ({ check, index }))
      .sort((a, b) => {
        const diff = priority[a.check.status] - priority[b.check.status];
        return diff !== 0 ? diff : a.index - b.index;
      })
      .map(({ check }) => check);
  }, [checkDetails]);

  if (checkDetails.length === 0) {
    return <></>;
  }

  const passingCount = checkDetails.filter(
    (check) => check.status === 'passing',
  ).length;

  return (
    <Stack gap="tight">
      <p className="text-3xs font-medium fg-secondary">
        Checks ({passingCount}/{checkDetails.length} passing)
      </p>
      <div
        className={
          scrollable
            ? `${scrollMaxHeightClassName} grid grid-cols-1 content-start gap-1 overflow-y-auto pr-1`
            : 'grid grid-cols-1 content-start gap-1 pr-1'
        }
      >
        {sortedChecks.map((check, index) => (
          <div
            key={`${check.name}::${index}`}
            className="flex items-center justify-between gap-2 text-xs"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <PullRequestCheckStatusMarker status={check.status} />
              <span className="truncate fg-primary/80">{check.name}</span>
            </span>
            {check.detailsUrl && (
              <TextLink
                href={check.detailsUrl}
                target="_blank"
                rel="noopener noreferrer"
                variant="quiet"
                className="shrink-0"
              >
                view &rarr;
              </TextLink>
            )}
          </div>
        ))}
      </div>
    </Stack>
  );
}
