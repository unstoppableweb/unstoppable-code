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

export const setAccountOverridesBodySchema = z
  .object({
    creditPriceOverrideUsd: creditSalePriceSchema.nullable().optional(),
  })
  .strict();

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
