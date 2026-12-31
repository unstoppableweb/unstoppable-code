import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { inherentOperationErrorSchema } from '../shared';
import { PipelineSharedInstallPinSchema } from '../pipeline/shared';

/**
 * CAN-9910 (W611): the Automations page's list, create, delete, Run now and
 * Run in (move a schedule to the cloud or back), and (W622) the install
 * dialog's shared install, a capability package's install stages and a
 * shared workflow review's approval, served by core-daemon to
 * the launching desktop's proven peer only. The daemon checks each request
 * against its own automation store (the schedule exists, at the revision it
 * read) and answers an unknown schedule itself; Electron main applies the
 * person's policy and runs the action as the store's owner host
 * (`owner.automation.manage`, scope `core:automation`).
 */
export const AUTOMATION_MANAGE_GRANT = 'core.automation.manage';

/** The page's own refusal for a schedule the store doesn't hold. */
export const AUTOMATION_MANAGE_NOT_FOUND_MESSAGE = 'Activity not found.';

const AUTOMATION_MANAGE_ERROR_CODES = [
  'core.automation.unreadable',
  'core.automation.manage.ownerUnavailable',
] as const;

const id = z.string().min(1).max(256);
/** A single-use token main keeps for the window that asked (never identity). */
const callerTicket = z.uuid();
/** The store revision the daemon read when it admitted the request. */
export const AutomationManageRevisionSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
/** The most top-level fields a page request or answer carries. */
const AUTOMATION_MANAGE_MAX_FIELDS = 64;
/** The Automations page's answer, shaped and checked by the desktop. */
export const AutomationManageAnswerSchema = boundedRecord(
  z.record(z.string(), canopyJsonValueSchemaWithin(12 * 1024 * 1024)),
  AUTOMATION_MANAGE_MAX_FIELDS,
);

export const AutomationManageListParamsSchema = z.strictObject({
  scope: z.enum(['all', 'selected-context']).optional(),
  includeWorkflowTargets: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const AutomationManageCreateParamsSchema = z.strictObject({
  // The form's request: main validates it as it always has.
  request: boundedRecord(
    z.record(z.string(), canopyJsonValueSchemaWithin(1024 * 1024)),
    AUTOMATION_MANAGE_MAX_FIELDS,
  ),
  callerTicket,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AutomationManageDeleteParamsSchema = z.strictObject({
  id,
  pendingUsageLimitResumeOnly: z.boolean().optional(),
  keepPipeline: z.boolean().optional(),
  workflow: z.boolean().optional(),
  callerTicket,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AutomationManageRunNowParamsSchema = z.strictObject({
  id,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AutomationManageMoveScheduleParamsSchema = z.strictObject({
  id,
  to: z.enum(['cloud', 'local']),
  // Checked by main against its destination and model schemas.
  destination: canopyJsonValueSchemaWithin(64 * 1024).optional(),
  models: canopyJsonValueSchemaWithin(256 * 1024).optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
/** The largest shared workflow install request (the reviewed share). */
export const AUTOMATION_MANAGE_INSTALL_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
/**
 * CAN-9910 (W622): the install dialog's one step (CAN-8147). The daemon
 * admits an update of an installed copy only when its store holds that
 * copy; main checks the request as it always has.
 */
export const AutomationManageInstallSharedParamsSchema = z.strictObject({
  request: boundedRecord(
    z.record(
      z.string(),
      canopyJsonValueSchemaWithin(AUTOMATION_MANAGE_INSTALL_REQUEST_MAX_BYTES),
    ),
    AUTOMATION_MANAGE_MAX_FIELDS,
  ),
  /** The installed copy this update applies to, as the request names it. */
  existingAutomationId: id.optional(),
  callerTicket,
  _meta: CanopyRequestMetadataSchema.optional(),
});
/**
 * CAN-9910 (W622): a capability package's Stage A (its pipelines, or their
 * preview), Stage B (the automation-owner install) or its removal. Main
 * checks the request and the account as it always has.
 */
export const AutomationManageInstallCapabilityPackageParamsSchema =
  z.strictObject({
    request: boundedRecord(
      z.record(z.string(), canopyJsonValueSchemaWithin(1024 * 1024)),
      AUTOMATION_MANAGE_MAX_FIELDS,
    ),
    _meta: CanopyRequestMetadataSchema.optional(),
  });
/**
 * CAN-9910 (W622): approving a shared workflow's review for a schedule the
 * store holds, at the reviewed install pin, and optionally running it.
 */
export const AutomationManageApproveSharedPipelineReviewParamsSchema =
  z.strictObject({
    id,
    installPin: PipelineSharedInstallPinSchema,
    runNow: z.boolean().optional(),
    callerTicket,
    _meta: CanopyRequestMetadataSchema.optional(),
  });
export const AutomationManageResultSchema = z.strictObject({
  revision: AutomationManageRevisionSchema,
  response: AutomationManageAnswerSchema,
});
export type AutomationManageListParams = z.output<
  typeof AutomationManageListParamsSchema
>;
export type AutomationManageCreateParams = z.output<
  typeof AutomationManageCreateParamsSchema
>;
export type AutomationManageDeleteParams = z.output<
  typeof AutomationManageDeleteParamsSchema
>;
export type AutomationManageRunNowParams = z.output<
  typeof AutomationManageRunNowParamsSchema
>;
export type AutomationManageMoveScheduleParams = z.output<
  typeof AutomationManageMoveScheduleParamsSchema
>;
export type AutomationManageInstallSharedParams = z.output<
  typeof AutomationManageInstallSharedParamsSchema
>;
export type AutomationManageInstallCapabilityPackageParams = z.output<
  typeof AutomationManageInstallCapabilityPackageParamsSchema
>;
export type AutomationManageApproveSharedPipelineReviewParams = z.output<
  typeof AutomationManageApproveSharedPipelineReviewParamsSchema
>;
export type AutomationManageResult = z.output<
  typeof AutomationManageResultSchema
>;

const query = {
  plane: 'core',
  domain: 'automation',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [AUTOMATION_MANAGE_GRANT],
  error: inherentOperationErrorSchema(AUTOMATION_MANAGE_ERROR_CODES),
} as const;
// A write the owner may have applied is never replayed.
const instruction = {
  ...query,
  idempotency: 'none',
  error: CanopyErrorPayloadSchema.extend({
    code: z.enum(AUTOMATION_MANAGE_ERROR_CODES).optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  }),
} as const;

export const CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.automation.manage.list': defineCanopyQuery({
      ...query,
      params: AutomationManageListParamsSchema,
      result: AutomationManageResultSchema,
    }),
  });

export const CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.automation.manage.create': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageCreateParamsSchema,
      result: AutomationManageResultSchema,
    }),
    'core.automation.manage.delete': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageDeleteParamsSchema,
      result: AutomationManageResultSchema,
    }),
    'core.automation.manage.runNow': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageRunNowParamsSchema,
      result: AutomationManageResultSchema,
    }),
    'core.automation.manage.moveSchedule': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageMoveScheduleParamsSchema,
      result: AutomationManageResultSchema,
    }),
    'core.automation.manage.installShared': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageInstallSharedParamsSchema,
      result: AutomationManageResultSchema,
    }),
    'core.automation.manage.installCapabilityPackage': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageInstallCapabilityPackageParamsSchema,
      result: AutomationManageResultSchema,
    }),
    'core.automation.manage.approveSharedPipelineReview':
      defineCanopyInstruction({
        ...instruction,
        params: AutomationManageApproveSharedPipelineReviewParamsSchema,
        result: AutomationManageResultSchema,
      }),
  });
