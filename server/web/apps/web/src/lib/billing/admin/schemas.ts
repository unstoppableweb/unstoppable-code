// ---------------------------------------------------------------------------
// Billing admin REST input schemas (CAN-1029).
//
// Strict zod schemas for the billing-admin REST endpoints. Every object is
// `.strict()` so a misspelled or extra key is a loud 400 instead of a silently
// dropped no-op (the same guarantee the removed MCP host gave callers). These
// mirror the `billing/admin` service input types exactly; the routes parse a
// request body against them and hand the result straight to the service.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { assertCreditSalePrice } from '../credit-price';

const creditSalePriceSchema = z.number().refine((value) => {
  try {
    assertCreditSalePrice(value);
    return true;
  } catch {
    return false;
  }
}, 'Invalid credit sale price');

/**
 * Body for `PATCH /api/admin/billing/accounts/[externalId]/overrides`. Only the
 * credit price override remains: the seat-price and credit-allotment overrides
 * went with subscription tiers.
 */
export const setAccountOverridesBodySchema = z
  .object({
    creditPriceOverrideUsd: creditSalePriceSchema.nullable().optional(),
  })
  .strict();

/** Body for `POST /api/admin/billing/accounts/[externalId]/credits`. */
export const grantCreditsBodySchema = z
  .object({
    amountCredits: z.number(),
    reason: z.string(),
  })
  .strict();

export type SetAccountOverridesBody = z.infer<
  typeof setAccountOverridesBodySchema
>;
export type GrantCreditsBody = z.infer<typeof grantCreditsBodySchema>;
