import { z } from 'zod';
import { OPERATION_STATUSES } from '@canopy/protocol/canopy-core';

export const ADMIN_CLOUD_RUN_LIST_LIMIT_MAX = 100;
const ADMIN_CLOUD_RUN_LIST_LIMIT_DEFAULT = 25;
export const ADMIN_CLOUD_RUN_CAP_MAX = 100;

const reasonSchema = z.string().trim().min(1).max(500);
const onBehalfOfSchema = z.string().trim().min(1).max(320).optional();
const externalIdSchema = z.uuid().transform((id) => id.toLowerCase());

export const adminCloudRunListQuerySchema = z
  .object({
    user: z.string().trim().min(1).max(320).optional(),
    organization: externalIdSchema.optional(),
    pipeline: z.string().trim().min(1).max(512).optional(),
    status: z.enum(OPERATION_STATUSES).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(ADMIN_CLOUD_RUN_LIST_LIMIT_MAX)
      .default(ADMIN_CLOUD_RUN_LIST_LIMIT_DEFAULT),
  })
  .strict();
export type AdminCloudRunListQuery = z.output<
  typeof adminCloudRunListQuerySchema
>;

export const adminCloudRunCancelBodySchema = z
  .object({ reason: reasonSchema, onBehalfOf: onBehalfOfSchema })
  .strict();
export type AdminCloudRunCancelBody = z.output<
  typeof adminCloudRunCancelBodySchema
>;

export const adminCloudRunAccountSchema = z
  .object({
    kind: z.enum(['user', 'organization']),
    id: externalIdSchema,
  })
  .strict();
export type AdminCloudRunAccount = z.output<typeof adminCloudRunAccountSchema>;

export const adminCloudRunCapBodySchema = z
  .object({
    cap: z.number().int().min(0).max(ADMIN_CLOUD_RUN_CAP_MAX),
    reason: reasonSchema,
    onBehalfOf: onBehalfOfSchema,
  })
  .strict();
export type AdminCloudRunCapBody = z.output<typeof adminCloudRunCapBodySchema>;

export const adminCloudRunCapClearBodySchema = z
  .object({ reason: reasonSchema, onBehalfOf: onBehalfOfSchema })
  .strict();
export type AdminCloudRunCapClearBody = z.output<
  typeof adminCloudRunCapClearBodySchema
>;

export const ADMIN_CLOUD_RUN_SPEND_CAP_MAX = 100_000;
export const ADMIN_CLOUD_RUN_SANDBOX_HOURS_MAX = 720;

const vcpusSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(4),
  z.literal(8),
]);

function decimalStep(step: number, places: number) {
  return (value: number, context: z.RefinementCtx): void => {
    const valuePlaces = (value.toString().split('.')[1] ?? '').length;
    const scale = Math.max(valuePlaces, places);
    const toInteger = (number: number) =>
      Number.parseInt(number.toFixed(scale).replace('.', ''), 10);
    if (toInteger(value) % toInteger(step) !== 0)
      context.addIssue({
        code: 'not_multiple_of',
        origin: 'number',
        divisor: step,
        input: value,
      });
  };
}

export const adminCloudRunLimitsBodySchema = z
  .object({
    spendCapCredits: z
      .number()
      .positive()
      .max(ADMIN_CLOUD_RUN_SPEND_CAP_MAX)
      .superRefine(decimalStep(0.000001, 6))
      .nullable()
      .optional(),
    sandboxHoursCap: z
      .number()
      .positive()
      .max(ADMIN_CLOUD_RUN_SANDBOX_HOURS_MAX)
      .superRefine(decimalStep(0.01, 2))
      .nullable()
      .optional(),
    defaultVcpus: vcpusSchema.nullable().optional(),
    maxVcpus: vcpusSchema.nullable().optional(),
    reason: reasonSchema,
    onBehalfOf: onBehalfOfSchema,
  })
  .strict()
  .refine(
    (body) =>
      body.spendCapCredits !== undefined ||
      body.sandboxHoursCap !== undefined ||
      body.defaultVcpus !== undefined ||
      body.maxVcpus !== undefined,
    { message: 'State at least one limit' },
  );
export type AdminCloudRunLimitsBody = z.output<
  typeof adminCloudRunLimitsBodySchema
>;

export const adminCloudRunLimitsClearBodySchema = z
  .object({ reason: reasonSchema, onBehalfOf: onBehalfOfSchema })
  .strict();
export type AdminCloudRunLimitsClearBody = z.output<
  typeof adminCloudRunLimitsClearBodySchema
>;

export const adminCloudRunKillSwitchBodySchema = z
  .object({
    engaged: z.boolean(),
    reason: reasonSchema,
    onBehalfOf: onBehalfOfSchema,
  })
  .strict();
export type AdminCloudRunKillSwitchBody = z.output<
  typeof adminCloudRunKillSwitchBodySchema
>;

export const adminCloudRunIdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/);
