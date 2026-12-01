import { z } from 'zod';
import { OPERATION_STATUSES } from '@canopy/protocol/canopy-core';

/** The largest page the admin run list serves. */
export const ADMIN_CLOUD_RUN_LIST_LIMIT_MAX = 100;
const ADMIN_CLOUD_RUN_LIST_LIMIT_DEFAULT = 25;
/** The largest per-account cap an administrator may set. */
export const ADMIN_CLOUD_RUN_CAP_MAX = 100;

/** Why an administrator acted; kept in the admin audit only. */
const reasonSchema = z.string().trim().min(1).max(500);
/** Who the change was made for, when a tool acts for a person (the hub). */
const onBehalfOfSchema = z.string().trim().min(1).max(320).optional();
/**
 * An external id, lowercased: run owners and admission queue keys name
 * accounts by their lowercase UUID, and the overrides are matched exactly.
 */
const externalIdSchema = z.uuid().transform((id) => id.toLowerCase());

export const adminCloudRunListQuerySchema = z
  .object({
    /** A person, by external id or email: their Personal runs and every run they started. */
    user: z.string().trim().min(1).max(320).optional(),
    /** An organization, by external id: its runs. */
    organization: externalIdSchema.optional(),
    /** The pipeline, as a run's start pins it (`shared:…` or `curated:…`). */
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

/** The account a cap applies to: a person or an organization, by external id. */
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

/** The largest spend cap per run an administrator may set, in AI Credits. */
export const ADMIN_CLOUD_RUN_SPEND_CAP_MAX = 100_000;
/** The most sandbox hours per run an administrator may allow. */
export const ADMIN_CLOUD_RUN_SANDBOX_HOURS_MAX = 720;

const vcpusSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(4),
  z.literal(8),
]);

/**
 * An account's run limits (CAN-6881): each field overrides its default, and
 * null keeps (or puts back) the default. At least one must be stated.
 */
export const adminCloudRunLimitsBodySchema = z
  .object({
    spendCapCredits: z
      .number()
      .positive()
      .max(ADMIN_CLOUD_RUN_SPEND_CAP_MAX)
      .multipleOf(0.000001)
      .nullable()
      .optional(),
    sandboxHoursCap: z
      .number()
      .positive()
      .max(ADMIN_CLOUD_RUN_SANDBOX_HOURS_MAX)
      .multipleOf(0.01)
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

/** An `Idempotency-Key` header: printable ASCII, as the admin audit stores it. */
export const adminCloudRunIdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/);
