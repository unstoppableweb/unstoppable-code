import {
  type BillingTopUpPaymentStatus,
  type BillingTopUpResponse,
} from '@canopy/protocol/billing';
/**
 * Shared account-billing communication contracts (CAN-1035 / T15).
 *
 * The non-payment READ contracts (summary, charges, invoices, credits
 * summary with its auto-top-up settings, ledger, payment-method display) now live in `@canopy/protocol/settings` so hosted
 * settings on desktop and web share one definition; this module re-exports
 * them so existing web imports keep working.
 *
 * The FINANCIAL request contracts below (setup intent, card mutation,
 * charging, automatic top-up mutation) stay in web on purpose: they are only reachable behind
 * `inlineCheckout` and never enter the hosted settings operation table.
 *
 * These wire types intentionally MIRROR the server DTOs rather than importing
 * them, so the Prisma `generated/client` enums and server-only modules stay
 * out of the browser bundle. Everything here is isomorphic.
 */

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

/* -------------------------------------------------------------------------- */
/* Route paths                                                                */
/* -------------------------------------------------------------------------- */

/*
 * Paths below are relative to the backend API base, NOT to the site origin:
 * the `/api` segment lives in `lib/backend-api/base.ts` alone so a split
 * deployment can point them at a separate backend origin. Pass them to
 * `fetchBackendUrl()`.
 */
/** Account billing API route paths (all gated by `requireBillingApiEnabled`). */
export const BILLING_API_ROUTES = {
  /** `GET` — the user's `BillingSummary`. */
  summary: ACCOUNT_BILLING_READ_ROUTES.summary,
  /** `GET` (cursor-paged) — the user's charge history. */
  history: ACCOUNT_BILLING_READ_ROUTES.history,
  /** `GET` (cursor-paged) — the user's derived billing-period invoices. */
  invoices: ACCOUNT_BILLING_READ_ROUTES.invoices,
  /** `POST` — mint a Stripe SetupIntent client secret. */
  setupIntent: '/account/billing/setup-intent',
  /** `POST` — confirm a SetupIntent and cache the resulting card. */
  paymentMethodConfirm: '/account/billing/payment-method/confirm',
  /** `DELETE` — remove the account's default payment method. */
  paymentMethod: '/account/billing/payment-method',
} as const;

/* -------------------------------------------------------------------------- */
/* Financial wire types — web only                                            */
/* -------------------------------------------------------------------------- */

/** `200` body for `POST /setup-intent`. */
export interface SetupIntentResponse {
  clientSecret: string;
}

/** Request body for `POST /payment-method/confirm`. */
export interface ConfirmPaymentMethodRequest {
  setupIntentId: string;
}

/**
 * Request body for the `PUT .../credits/auto-top-up` route. Mirrors the service
 * `AutoTopUpSettingsInput`. `enabled` is required; the tuning fields are
 * optional (the engine falls back to catalog defaults on first enable), and a
 * `null` `maxMonthlyUsd` means "unlimited" (clear the cap).
 */
export interface AutoTopUpSettingsInput {
  enabled: boolean;
  amountUsd?: number;
  thresholdCredits?: number;
  maxMonthlyUsd?: number | null;
}

/** `200` body for `POST .../credits/top-up`. Mirrors the service `ChargeTopUpResult`. */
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

/** Error `code` returned as a `409` when the owner has no saved default card. */
export const NO_SAVED_CARD_CODE = 'no_saved_card';

/* -------------------------------------------------------------------------- */
/* Runtime type guards                                                        */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isSetupIntentResponse(
  value: unknown,
): value is SetupIntentResponse {
  return isRecord(value) && typeof value.clientSecret === 'string';
}

/**
 * Validate a top-up answer off the wire. The status is checked against the
 * payment lifecycle rather than "any string": the checkout decides between
 * settled, processing and authentication from it, so an unknown value must
 * fail closed instead of reading as a completed purchase.
 */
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
