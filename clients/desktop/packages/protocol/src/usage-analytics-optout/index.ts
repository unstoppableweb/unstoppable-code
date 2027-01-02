import { z } from 'zod';
import type { BrandReleaseFlavor } from '../brand';

export const USAGE_ANALYTICS_OPT_OUT_PATH = '/api/usage-analytics/opt-out';

export const USAGE_ANALYTICS_OPT_OUT_REASONS = ['personal', 'org'] as const;
export const USAGE_ANALYTICS_OPT_OUT_CHANNELS = [
  'internal',
  'rc',
  'stable',
] as const satisfies readonly BrandReleaseFlavor[];

export const UsageAnalyticsOptOutPingSchema = z
  .object({
    reason: z.enum(USAGE_ANALYTICS_OPT_OUT_REASONS),
    channel: z.enum(USAGE_ANALYTICS_OPT_OUT_CHANNELS),
  })
  .strict();

export type UsageAnalyticsOptOutPing = z.output<
  typeof UsageAnalyticsOptOutPingSchema
>;
