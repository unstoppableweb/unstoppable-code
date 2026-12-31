'use client';

import type { JSX } from 'react';
import { InlineMeasuredSkeleton } from '../../primitives/Skeleton';

/**
 * A panel tab's label while what the tab holds is still loading: one
 * measured bar the width of a short title, in place of a placeholder name.
 * `label` names the wait for screen readers, since the bar itself is hidden
 * from them.
 */
export function PanelTabLabelSkeleton({
  label,
}: {
  /** What the tab is waiting for: "Loading chats". */
  readonly label: string;
}): JSX.Element {
  return (
    <span className="min-w-0" data-testid="panel-tab-label-skeleton">
      <span className="sr-only">{label}</span>
      <InlineMeasuredSkeleton>Chat title</InlineMeasuredSkeleton>
    </span>
  );
}
