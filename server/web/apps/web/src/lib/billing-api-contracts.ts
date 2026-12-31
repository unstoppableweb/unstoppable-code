import {
  type BillingTopUpPaymentStatus,
  type BillingTopUpResponse,
} from '@canopy/protocol/billing';

import { ACCOUNT_BILLING_READ_ROUTES } from '@canopy/protocol/settings/billing';

export {
  ACCOUNT_BILLING_READ_ROUTES,
  billingHistoryPath,
  billingInvoicesPath,
  isBillingSummary,
  isChargePage,
  isInvoicePage,
  isPaymentMethodSummary,
  isCreditsSummary,
  isCreditsAutoTopUpSettingsResponse,
  isCreditsLedgerPage,
  CREDITS_USAGE_PERIOD_KINDS,
  type BillingModel,
  type BillingLiveStatus,
  type BillingSummaryPlan,
  type BillingSummaryPaymentMethod,
  type BillingSummaryTrial,
  type AccountBillingOrg,
  type PendingCancellation,
  type BillingSummary,
  type ChargeHistoryItem,
  type ChargePage,
  type InvoiceListItem,
  type InvoicePage,
  type PaymentMethodSummary,
  type CreditsConsumptionSplit,
  type CreditsAutoTopUpSettings,
  type CreditsUsagePeriodKind,
  type CreditsSummary,
  type CreditsLedgerPage,
} from '@canopy/protocol/settings/billing';

export const BILLING_API_ROUTES = {
  summary: ACCOUNT_BILLING_READ_ROUTES.summary,
  history: ACCOUNT_BILLING_READ_ROUTES.history,
  invoices: ACCOUNT_BILLING_READ_ROUTES.invoices,
  setupIntent: '/account/billing/setup-intent',
  paymentMethodConfirm: '/account/billing/payment-method/confirm',
  paymentMethod: '/account/billing/payment-method',
} as const;

export interface SetupIntentResponse {
  clientSecret: string;
}

export interface ConfirmPaymentMethodRequest {
  setupIntentId: string;
}

export interface AutoTopUpSettingsInput {
  enabled: boolean;
  amountUsd?: number;
  thresholdCredits?: number;
  maxMonthlyUsd?: number | null;
}

export type TopUpResult = BillingTopUpResponse;

const TOP_UP_PAYMENT_STATUSES: readonly BillingTopUpPaymentStatus[] = [
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'processing',
  'requires_capture',
  'canceled',
  'succeeded',
];

export const NO_SAVED_CARD_CODE = 'no_saved_card';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isSetupIntentResponse(
  value: unknown,
): value is SetupIntentResponse {
  return isRecord(value) && typeof value.clientSecret === 'string';
}

export function isTopUpResult(value: unknown): value is TopUpResult {
  return (
    isRecord(value) &&
    typeof value.paymentIntentId === 'string' &&
    TOP_UP_PAYMENT_STATUSES.some((status) => status === value.status) &&
    typeof value.billingAccountId === 'string' &&
    typeof value.totalChargeUsd === 'number' &&
    Number.isFinite(value.totalChargeUsd) &&
    (value.creditsAvailable === undefined ||
      typeof value.creditsAvailable === 'boolean') &&
    (value.clientSecret === undefined || typeof value.clientSecret === 'string')
  );
}
