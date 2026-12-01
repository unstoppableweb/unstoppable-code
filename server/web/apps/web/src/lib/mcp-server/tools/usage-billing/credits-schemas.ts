import { z } from 'zod';

const uuid = z.string().uuid();
const isoDateTime = z.string().datetime();

export const usageCreditsInputSchema = z.strictObject({
  organizationId: uuid.optional(),
});

export const creditsSummaryOutputSchema = z.strictObject({
  balanceCredits: z.number(),
  balanceUsd: z.number(),
  creditPriceUsd: z.number(),
  split: z.strictObject({
    dripCredits: z.string(),
    allotmentCredits: z.string(),
    purchasedCredits: z.string(),
  }),
  allotmentTotalCredits: z.number(),
  // Retired daily free credits (CAN-4771): always 0, off, and null.
  dailyDripCapCredits: z.literal(0),
  dailyDrip: z.strictObject({
    enabled: z.literal(false),
    capCredits: z.literal(0),
  }),
  nextRefillAt: z.null(),
  nextAllotmentAt: isoDateTime.nullable(),
  autoTopUp: z.strictObject({
    enabled: z.boolean(),
    amountUsd: z.number().nullable(),
    thresholdCredits: z.number().nullable(),
    maxMonthlyUsd: z.number().nullable(),
    disabledReason: z.string().nullable(),
  }),
  monthlySpentUsd: z.number(),
  usedThisCycleCredits: z.number(),
  usagePeriodStart: isoDateTime,
  usagePeriodEnd: isoDateTime.nullable(),
  usagePeriodKind: z.enum([
    'billing-cycle',
    'calendar-month',
    'rolling-30-days',
  ]),
  monthlyResetAt: isoDateTime,
  activeSource: z.enum(['unstoppable', 'canopy']),
  udLinked: z.boolean(),
  orgPool: z
    .strictObject({ orgId: uuid, orgName: z.string() })
    .nullable()
    .optional(),
  seatCount: z.number().optional(),
  perSeatAllotmentCredits: z.number().optional(),
});

export type CreditsSummaryOutput = z.infer<typeof creditsSummaryOutputSchema>;

export const usageCreditsLedgerInputSchema = z.strictObject({
  organizationId: uuid.optional(),
  cursor: uuid.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});

export const usageCreditsLedgerOutputSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      id: uuid,
      createdAt: isoDateTime,
      credits: z.number(),
      source: z.literal('canopy'),
      description: z.string(),
    }),
  ),
  nextCursor: uuid.nullable(),
});

export type UsageCreditsLedgerInput = z.infer<
  typeof usageCreditsLedgerInputSchema
>;
export type UsageCreditsLedgerOutput = z.infer<
  typeof usageCreditsLedgerOutputSchema
>;
