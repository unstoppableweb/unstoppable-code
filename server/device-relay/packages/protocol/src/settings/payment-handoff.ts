import { z } from 'zod';
import {
  BILLING_PAYMENT_MODALS,
  type BillingPaymentModalIntent,
  type SettingsPaymentOwner,
} from '../billing/payment-intent';
import {
  BILLING_TOP_UP_MAX_USD,
  BILLING_TOP_UP_MIN_USD,
  MODEL_LIBRARY_UNLOCK_SOURCES,
  isBillingIntentIdentifier,
  isBillingRequestId,
} from '../billing/top-up-intent';
import { settingsRouteIdSchema } from './routes';

export type { SettingsPaymentOwner };

export const settingsPaymentOwnerSchema = z.union([
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: settingsRouteIdSchema,
  }),
]);

export const settingsPaymentHandoffIntentSchema = z.union([
  z.strictObject({
    kind: z.literal('top-up'),
    reason: z.enum(['credits', 'unlock_models']),
    source: z.enum(MODEL_LIBRARY_UNLOCK_SOURCES).optional(),
    modelId: z.string().refine(isBillingIntentIdentifier).optional(),
    chatId: z.string().refine(isBillingIntentIdentifier).optional(),
    amountUsd: z
      .number()
      .min(BILLING_TOP_UP_MIN_USD)
      .max(BILLING_TOP_UP_MAX_USD)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('modal'),
    modal: z.enum(BILLING_PAYMENT_MODALS),
  }),
]);

export type SettingsPaymentHandoffIntent = z.infer<
  typeof settingsPaymentHandoffIntentSchema
>;

export const settingsPaymentHandoffRequestSchema = z.strictObject({
  owner: settingsPaymentOwnerSchema,
  intent: settingsPaymentHandoffIntentSchema,
});

export type SettingsPaymentHandoffRequest = z.infer<
  typeof settingsPaymentHandoffRequestSchema
>;

export const SETTINGS_PAYMENT_HANDOFF_FAILURES = [
  'unavailable',
  'forbidden',
  'identity_changed',
  'browser_failed',
  'failed',
] as const;

export type SettingsPaymentHandoffFailure =
  (typeof SETTINGS_PAYMENT_HANDOFF_FAILURES)[number];

export const settingsPaymentHandoffResultSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    requestId: z.string().refine(isBillingRequestId).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(SETTINGS_PAYMENT_HANDOFF_FAILURES),
  }),
]);

export type SettingsPaymentHandoffResult = z.infer<
  typeof settingsPaymentHandoffResultSchema
>;

export const settingsPaymentHandoffAvailabilitySchema = z.strictObject({
  available: z.boolean(),
});

export type SettingsPaymentHandoffAvailability = z.infer<
  typeof settingsPaymentHandoffAvailabilitySchema
>;

export function paymentModalIntentForHandoff(
  intent: Extract<SettingsPaymentHandoffIntent, { kind: 'modal' }>,
  requestId: string,
): BillingPaymentModalIntent {
  return { modal: intent.modal, requestId };
}
