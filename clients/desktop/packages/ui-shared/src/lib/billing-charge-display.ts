import type { BillingStatusTone } from './billing-status-tone';

export type BillingChargeKind =
  | 'SUBSCRIPTION_RENEWAL'
  | 'CREDIT_TOP_UP'
  | 'ONE_TIME'
  | 'SEAT_PRORATION'
  | 'PLAN_CHANGE_PRORATION';

export type BillingChargeStatus =
  | 'PENDING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'REFUNDED';

export type BillingChargeDisplayStatus =
  | BillingChargeStatus
  | 'PARTIALLY_REFUNDED';

export const BILLING_CHARGE_KIND_LABELS: Readonly<
  Record<BillingChargeKind, string>
> = {
  SUBSCRIPTION_RENEWAL: 'Subscription renewal',
  CREDIT_TOP_UP: 'Credit purchase',
  ONE_TIME: 'One-time charge',
  SEAT_PRORATION: 'Added seat (prorated)',
  PLAN_CHANGE_PRORATION: 'Plan upgrade (prorated)',
};

export const BILLING_CHARGE_STATUS_LABELS: Readonly<
  Record<BillingChargeStatus, string>
> = {
  PENDING: 'Pending',
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
  REFUNDED: 'Refunded',
};

export const BILLING_CHARGE_DISPLAY_STATUS_LABELS: Readonly<
  Record<BillingChargeDisplayStatus, string>
> = {
  ...BILLING_CHARGE_STATUS_LABELS,
  PARTIALLY_REFUNDED: 'Partially refunded',
};

export function humanizeEnumToken(raw: string): string {
  const spaced = raw.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (spaced === '') {
    return '';
  }
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function lookupLabel(
  labels: Readonly<Record<string, string>>,
  raw: string,
): string {
  if (Object.prototype.hasOwnProperty.call(labels, raw)) {
    return labels[raw];
  }
  return humanizeEnumToken(raw);
}

export function humanizeBillingChargeKind(kind: string): string {
  return lookupLabel(BILLING_CHARGE_KIND_LABELS, kind);
}

export function humanizeBillingChargeStatus(status: string): string {
  return lookupLabel(BILLING_CHARGE_DISPLAY_STATUS_LABELS, status);
}

export function resolveBillingChargeDisplayStatus(
  status: string,
  amountUsd: number,
  amountRefundedUsd: number | null | undefined,
): string {
  if (status !== 'SUCCEEDED' && status !== 'REFUNDED') {
    return status;
  }
  const refunded = amountRefundedUsd ?? 0;
  if (!Number.isFinite(refunded) || refunded <= 0) {
    return status;
  }
  if (!Number.isFinite(amountUsd) || refunded >= amountUsd) {
    return 'REFUNDED';
  }
  return 'PARTIALLY_REFUNDED';
}

export const BILLING_CHARGE_STATUS_TONES: Readonly<
  Record<BillingChargeStatus, BillingStatusTone>
> = {
  PENDING: 'warning',
  SUCCEEDED: 'neutral',
  FAILED: 'danger',
  REFUNDED: 'info',
};

export const BILLING_CHARGE_DISPLAY_STATUS_TONES: Readonly<
  Record<BillingChargeDisplayStatus, BillingStatusTone>
> = {
  ...BILLING_CHARGE_STATUS_TONES,
  PARTIALLY_REFUNDED: 'info',
};

const TONES_BY_STATUS_KEY: ReadonlyMap<string, BillingStatusTone> = new Map(
  Object.entries(BILLING_CHARGE_DISPLAY_STATUS_TONES),
);

export function billingChargeStatusTone(status: string): BillingStatusTone {
  return TONES_BY_STATUS_KEY.get(status) ?? 'neutral';
}
