import type { JSX } from 'react';
import { Badge, type BadgeTone } from '../primitives/Badge';

export type CheckStatusBadgeStatus =
  | 'success'
  | 'failure'
  | 'pending'
  | 'neutral';

export interface CheckStatusBadgeProps {
  status: CheckStatusBadgeStatus;
  dataTestId?: string;
}

const CHECK_STATUS_BADGE: Readonly<
  Record<CheckStatusBadgeStatus, { tone: BadgeTone; label: string }>
> = {
  success: { tone: 'success', label: 'Passing' },
  failure: { tone: 'danger', label: 'Failing' },
  pending: { tone: 'info', label: 'Running' },
  neutral: { tone: 'neutral', label: 'Neutral' },
};

export function CheckStatusBadge({
  status,
  dataTestId,
}: CheckStatusBadgeProps): JSX.Element {
  const { tone, label } = CHECK_STATUS_BADGE[status];
  return (
    <Badge tone={tone} data-testid={dataTestId}>
      {label}
    </Badge>
  );
}
