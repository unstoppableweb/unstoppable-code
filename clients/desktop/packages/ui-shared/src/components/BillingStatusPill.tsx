import type { JSX } from 'react';
import { badgeClassName } from '../lib/badge';
import {
  BILLING_STATUS_BADGE_TONE,
  type BillingStatusTone,
} from '../lib/billing-status-tone';

export interface BillingStatusPillProps {
  label: string;
  tone: BillingStatusTone;
  'data-testid'?: string;
}

export function BillingStatusPill({
  label,
  tone,
  'data-testid': testId,
}: BillingStatusPillProps): JSX.Element {
  return (
    <span
      className={badgeClassName(BILLING_STATUS_BADGE_TONE[tone])}
      data-testid={testId}
    >
      {label}
    </span>
  );
}
