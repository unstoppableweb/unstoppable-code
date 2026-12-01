import { z } from 'zod';
import { isCanonicalUuid } from '@/lib/uuid';

const canonicalUuidSchema = z.string().refine(isCanonicalUuid, {
  message: 'Expected a canonical lowercase UUID.',
});

const isoDateTimeSchema = z.string().datetime({ offset: true });
const metricSchema = z.number();

export const usageGetInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema,
  scope: z.enum(['organization', 'team']).optional(),
  teamId: canonicalUuidSchema.optional(),
  granularity: z.enum(['hour', 'day', 'week']).optional(),
  start: z.string().max(256).optional(),
  end: z.string().max(256).optional(),
  userId: canonicalUuidSchema.optional(),
  groupBy: z
    .enum(['user', 'model', 'provider', 'pipeline', 'worktree'])
    .optional(),
});

const usageHeadlineSchema = z.strictObject({
  key: z.string().max(128),
  label: z.string().max(512),
  value: metricSchema,
  previousValue: metricSchema.nullable(),
  unit: z.enum(['currency', 'count', 'tokens']),
});

const tokenBucketSchema = z.strictObject({
  bucketStartIso: isoDateTimeSchema,
  key: z.string().max(512),
  inputTokens: metricSchema,
  outputTokens: metricSchema,
  cacheReadInputTokens: metricSchema,
  cacheCreationInputTokens: metricSchema,
});

const costBucketSchema = z.strictObject({
  bucketStartIso: isoDateTimeSchema,
  key: z.string().max(512),
  totalCostUsd: metricSchema,
});

const userUsageSchema = z.strictObject({
  userId: z.string().uuid().nullable(),
  userName: z.string().max(512).nullable(),
  impactScore: metricSchema,
  totalCostUsd: metricSchema,
  inputTokens: metricSchema,
  outputTokens: metricSchema,
  turnCount: metricSchema,
  prsMerged: metricSchema,
  pipelineRuns: metricSchema,
});

const impactBucketSchema = z.strictObject({
  bucketStartIso: isoDateTimeSchema,
  key: z.string().max(512),
  impactScore: metricSchema,
});

const expensiveRunSchema = z.strictObject({
  turnCount: metricSchema,
  provider: z.string().max(128),
  model: z.string().max(256).nullable(),
  totalCostUsd: metricSchema,
  startedAtIso: isoDateTimeSchema,
  status: z.string().max(128),
  eventType: z.string().max(128),
  durationMs: metricSchema.nullable(),
  inputTokens: metricSchema,
  outputTokens: metricSchema,
});

const autoRoutingSavingsSchema = z.strictObject({
  autoTurnCount: metricSchema,
  comparableTurnCount: metricSchema,
  benchmarkEstimatedExecutionCostUsd: metricSchema.nullable(),
  selectedExecutionCostUsd: metricSchema.nullable(),
  routingCostUsd: metricSchema.nullable(),
  actualWithAutoCostUsd: metricSchema.nullable(),
  netEstimatedSavingsUsd: metricSchema.nullable(),
  previousNetEstimatedSavingsUsd: metricSchema.nullable(),
});

const billedCostSchema = z.strictObject({
  byBucket: z.array(costBucketSchema),
  totalUsd: metricSchema,
  previousTotalUsd: metricSchema.nullable(),
  savingsUsd: metricSchema,
  plans: z.array(
    z.strictObject({
      provider: z.string().max(128),
      planKey: z.string().max(256),
      label: z.string().max(512),
      accountCount: metricSchema,
      effectiveMonthlyUsd: metricSchema.nullable(),
      monthsActive: metricSchema,
      billedUsd: metricSchema,
    }),
  ),
  unpricedAccountCount: metricSchema,
});

/**
 * Explicit customer-safe projection of TeamUsageResponse. In particular it
 * contains no host paths or per-run/session/worktree identifiers.
 */
export const usageGetOutputSchema = z.strictObject({
  scope: z.enum(['organization', 'team']),
  teamId: z.string().uuid().nullable(),
  range: z.strictObject({
    startIso: isoDateTimeSchema,
    endIso: isoDateTimeSchema,
    granularity: z.enum(['hour', 'day', 'week']),
  }),
  filterUserId: z.string().uuid().nullable(),
  headline: z.array(usageHeadlineSchema),
  tokensByProvider: z.array(tokenBucketSchema),
  tokensByModel: z.array(tokenBucketSchema),
  costByProvider: z.array(costBucketSchema),
  costByModel: z.array(costBucketSchema),
  toolCategoryTotals: z.array(
    z.strictObject({ toolCategory: z.string().max(128), total: metricSchema }),
  ),
  eventTypeStatusCounts: z.array(
    z.strictObject({
      eventType: z.string().max(128),
      status: z.string().max(128),
      count: metricSchema,
    }),
  ),
  byUser: z.array(userUsageSchema),
  impactByUser: z.array(impactBucketSchema),
  pipelines: z.strictObject({
    pipelineCount: metricSchema,
    runCount: metricSchema,
    turnCount: metricSchema,
    agentTimeMs: metricSchema,
    totalCostUsd: metricSchema,
    inputTokens: metricSchema,
    outputTokens: metricSchema,
  }),
  mostExpensiveRuns: z.array(expensiveRunSchema),
  autoRoutingSavings: autoRoutingSavingsSchema.optional(),
  billedCost: billedCostSchema.optional(),
});

export type UsageGetInput = z.infer<typeof usageGetInputSchema>;
export type UsageGetOutput = z.infer<typeof usageGetOutputSchema>;
