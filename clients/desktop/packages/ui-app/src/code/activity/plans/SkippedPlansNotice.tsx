import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';

export function SkippedPlansNotice({
  count,
}: {
  readonly count: number | undefined;
}): JSX.Element | null {
  if (count === undefined || count <= 0) return null;
  return (
    <Notice intent="attention" data-testid="activity-plans-skipped">
      {count === 1
        ? "1 plan in this worktree couldn't be read, so it isn't shown."
        : `${String(count)} plans in this worktree couldn't be read, so they aren't shown.`}
    </Notice>
  );
}
