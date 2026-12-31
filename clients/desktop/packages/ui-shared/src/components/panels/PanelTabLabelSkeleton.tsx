'use client';

import type { JSX } from 'react';
import { InlineMeasuredSkeleton } from '../../primitives/Skeleton';

export function PanelTabLabelSkeleton({
  label,
}: {
  readonly label: string;
}): JSX.Element {
  return (
    <span className="min-w-0" data-testid="panel-tab-label-skeleton">
      <span className="sr-only">{label}</span>
      <InlineMeasuredSkeleton>Chat title</InlineMeasuredSkeleton>
    </span>
  );
}
