import { z } from 'zod';

export const CLOUD_DELEGATION_MAX_DEPTH = 8;
export const DEFAULT_CLOUD_DELEGATION_MAX_DEPTH = 3;
export const CLOUD_DELEGATION_MAX_CONCURRENT = 64;
export const DEFAULT_CLOUD_DELEGATION_MAX_CONCURRENT = 5;

export const ACCOUNT_DELEGATION_SETTINGS_PATH = '/api/v1/settings/delegation';

const maxDepthSchema = z.number().int().min(1).max(CLOUD_DELEGATION_MAX_DEPTH);
const maxConcurrentSchema = z
  .number()
  .int()
  .min(1)
  .max(CLOUD_DELEGATION_MAX_CONCURRENT);

export const accountDelegationSettingsSchema = z.looseObject({
  maxDepth: maxDepthSchema,
  maxConcurrent: maxConcurrentSchema,
});

export type AccountDelegationSettings = z.infer<
  typeof accountDelegationSettingsSchema
>;

export const accountDelegationSettingsUpdateSchema = z
  .strictObject({
    maxDepth: maxDepthSchema.optional(),
    maxConcurrent: maxConcurrentSchema.optional(),
  })
  .refine(
    (update) =>
      update.maxDepth !== undefined || update.maxConcurrent !== undefined,
    { message: 'Send maxDepth, maxConcurrent or both.' },
  );

export type AccountDelegationSettingsUpdate = z.infer<
  typeof accountDelegationSettingsUpdateSchema
>;

export function normalizeAccountDelegationSettings(stored: {
  readonly maxDepth: number | null | undefined;
  readonly maxConcurrent: number | null | undefined;
}): AccountDelegationSettings {
  const depth = maxDepthSchema.safeParse(stored.maxDepth);
  const concurrent = maxConcurrentSchema.safeParse(stored.maxConcurrent);
  return {
    maxDepth: depth.success ? depth.data : DEFAULT_CLOUD_DELEGATION_MAX_DEPTH,
    maxConcurrent: concurrent.success
      ? concurrent.data
      : DEFAULT_CLOUD_DELEGATION_MAX_CONCURRENT,
  };
}
