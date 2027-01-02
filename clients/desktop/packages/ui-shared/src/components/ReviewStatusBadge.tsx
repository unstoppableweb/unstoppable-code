import type { JSX } from 'react';
import { badgeClassName, type BadgeTone } from '../lib/badge';

export type ReviewStatusBadgeStatus =
  | 'approved'
  | 'changes-requested'
  | 'pending'
  | 'none';

export interface ReviewStatusBadgeProps {
  status: ReviewStatusBadgeStatus;
  label?: string;
  approvedTone?: 'success' | 'muted';
  dataTestId?: string;
}

const CONFIG: Record<
  ReviewStatusBadgeStatus,
  { label: string; tone: BadgeTone }
> = {
  approved: { label: 'Approved', tone: 'success' },
  'changes-requested': { label: 'Changes requested', tone: 'warning' },
  pending: { label: 'Pending review', tone: 'neutral' },
  none: { label: 'No reviews', tone: 'neutral' },
};

export function ReviewStatusBadge({
  status,
  label,
  approvedTone = 'success',
  dataTestId,
}: ReviewStatusBadgeProps): JSX.Element {
  const config = CONFIG[status];
  const tone: BadgeTone =
    status === 'approved' && approvedTone === 'muted' ? 'neutral' : config.tone;
  const title =
    status === 'approved' && approvedTone === 'muted'
      ? 'Has PR approval but is not ready to merge'
      : undefined;
  const ariaLabel =
    status === 'approved' && approvedTone === 'muted'
      ? 'Approved, not ready to merge'
      : undefined;
  return (
    <span
      data-testid={dataTestId}
      className={badgeClassName(tone)}
      data-badge-tone={tone}
      title={title}
      aria-label={ariaLabel}
    >
      {label ?? config.label}
    </span>
  );
}
