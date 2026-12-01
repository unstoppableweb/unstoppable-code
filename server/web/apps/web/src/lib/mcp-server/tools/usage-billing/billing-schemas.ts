import { BILLING_CAPABILITIES } from '@canopy/protocol';
import { z } from 'zod';

export const BILLING_PAGE_DEFAULT_LIMIT = 3;
export const BILLING_PAGE_MAX_LIMIT = 24;

const isoDateTimeSchema = z.iso.datetime();
// Browser billing DTOs preserve Stripe's lowercase ISO currency codes (e.g. "usd").
const currencySchema = z.string().regex(/^[A-Za-z]{3}$/);

const billingPlanSchema = z.strictObject({
  key: z.string().min(1).max(128),
  displayName: z.string().max(512),
  billingModel: z.enum(['FLAT', 'PER_SEAT']),
});

const billingTrialSchema = z.strictObject({
  active: z.boolean(),
  endsAt: isoDateTimeSchema,
});

const billingPaymentMethodSchema = z.strictObject({
  brand: z.string().max(64),
  last4: z.string().max(4),
  expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2000).max(9999),
});

const pendingCancellationSchema = z.strictObject({
  effectiveAt: isoDateTimeSchema,
  requestedAt: isoDateTimeSchema.nullable(),
});

/** Customer-facing projection returned by the browser billing summary routes. */
export const billingSummarySchema = z.strictObject({
  plan: billingPlanSchema.nullable(),
  status: z.enum(['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED']).nullable(),
  trial: billingTrialSchema.nullable(),
  nextBillingDate: isoDateTimeSchema.nullable(),
  nextBillingAmountUsd: z.number().finite().nullable(),
  upgradeChargeUsd: z.number().finite().nullable().optional(),
  seatCount: z.number().int().nonnegative().nullable(),
  paymentMethod: billingPaymentMethodSchema.nullable(),
  // Signed: the ledger allows an overdraft.
  walletBalanceUsd: z.number().finite(),
  capabilities: z.array(z.enum(BILLING_CAPABILITIES)),
  trialEndedAt: isoDateTimeSchema.nullable(),
  lapseReason: z
    .enum(['trial_ended', 'payment_failed', 'subscription_ended'])
    .nullable(),
  coverageNotes: z.array(z.string().max(512)),
  pendingCancellation: pendingCancellationSchema.nullable(),
  complimentary: z.boolean(),
});

const invoiceItemSchema = z.strictObject({
  /** Opaque UUID cursor derived reversibly from periodStart. */
  invoiceId: z.uuid(),
  number: z.string().min(1).max(64),
  issuedAt: isoDateTimeSchema,
  periodStart: isoDateTimeSchema,
  periodEnd: isoDateTimeSchema,
  currency: currencySchema,
  status: z.enum([
    'PAID',
    'REFUNDED',
    'PARTIALLY_REFUNDED',
    'NO_CHARGES',
    'DUE',
    'FREE_TRIAL',
  ]),
  isCurrent: z.boolean(),
  totalUsd: z.number().finite().nonnegative(),
  amountPaidUsd: z.number().finite().nonnegative(),
  amountRefundedUsd: z.number().finite().nonnegative(),
  lineItemCount: z.number().int().nonnegative(),
  cardBrand: z.string().max(64).nullable(),
  cardLast4: z.string().max(4).nullable(),
});

const chargeItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum([
    'SUBSCRIPTION_RENEWAL',
    'CREDIT_TOP_UP',
    'ONE_TIME',
    'SEAT_PRORATION',
    'PLAN_CHANGE_PRORATION',
  ]),
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED']),
  amountUsd: z.number().finite().nonnegative(),
  amountRefundedUsd: z.number().finite().nonnegative(),
  currency: currencySchema,
  description: z.string().max(512).nullable(),
  seatCount: z.number().int().nonnegative().nullable(),
  periodStart: isoDateTimeSchema.nullable(),
  periodEnd: isoDateTimeSchema.nullable(),
  cardBrand: z.string().max(64).nullable(),
  cardLast4: z.string().max(4).nullable(),
  createdAt: isoDateTimeSchema,
});

export const billingGetInputSchema = z.strictObject({
  organizationId: z.uuid().optional(),
});

export const billingGetOutputSchema = billingSummarySchema;

export const billingInvoicesListInputSchema = z.strictObject({
  kind: z.enum(['invoices', 'payments']),
  organizationId: z.uuid().optional(),
  limit: z.number().int().min(1).max(BILLING_PAGE_MAX_LIMIT).optional(),
  cursor: z.uuid().optional(),
});

export const billingInvoicesListOutputSchema = z.strictObject({
  items: z.array(z.union([invoiceItemSchema, chargeItemSchema])),
  nextCursor: z.uuid().nullable(),
});
