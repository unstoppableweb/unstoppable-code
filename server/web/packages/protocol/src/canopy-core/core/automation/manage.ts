import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { utf8ByteLength } from '../../utf8-length';
import { inherentOperationErrorSchema } from '../shared';
import { PipelineSharedInstallPinSchema } from '../pipeline/shared';
import {
  AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE,
  SchedulableWorkflowsSchema,
} from '../../../automations/schedule-manage';

export const AUTOMATION_MANAGE_GRANT = 'core.automation.manage';

export const AUTOMATION_MANAGE_NOT_FOUND_MESSAGE = 'Activity not found.';

const AUTOMATION_MANAGE_ERROR_CODES = [
  'core.automation.unreadable',
  'core.automation.manage.ownerUnavailable',
  AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE,
] as const;

const id = z.string().min(1).max(256);
const callerTicket = z.uuid().optional();
export const AutomationManageRemoteCallerSchema = z.strictObject({
  kind: z.literal('remote_control'),
});
export type AutomationManageRemoteCaller = z.output<
  typeof AutomationManageRemoteCallerSchema
>;
export const AutomationManageRemoteCreatorSchema =
  AutomationManageRemoteCallerSchema.extend({
    accountId: z.string().min(1).max(256).optional(),
    deviceId: z.string().min(1).max(256).optional(),
  });
export type AutomationManageRemoteCreator = z.output<
  typeof AutomationManageRemoteCreatorSchema
>;
export const AutomationManageRevisionSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
const AUTOMATION_MANAGE_MAX_FIELDS = 64;
export const AutomationManageAnswerSchema = boundedRecord(
  z.record(z.string(), canopyJsonValueSchemaWithin(12 * 1024 * 1024)),
  AUTOMATION_MANAGE_MAX_FIELDS,
);

export const AutomationManageListParamsSchema = z.strictObject({
  scope: z.enum(['all', 'selected-context']).optional(),
  includeWorkflowTargets: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const AutomationManageWorkflowListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const AutomationManageCreateParamsSchema = z.strictObject({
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
export const AutomationManageSetEnabledParamsSchema = z.strictObject({
  id,
  enabled: z.boolean(),
  callerTicket,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AUTOMATION_MANAGE_UPDATE_FIELD_MAX_BYTES = 12 * 1024 * 1024;
export const AUTOMATION_MANAGE_UPDATE_MAX_BYTES = 15 * 1024 * 1024;

function fitsUpdate(patch: unknown): boolean {
  const json = JSON.stringify(patch);
  return (
    json.length <= AUTOMATION_MANAGE_UPDATE_MAX_BYTES &&
    utf8ByteLength(json) <= AUTOMATION_MANAGE_UPDATE_MAX_BYTES
  );
}

export const AutomationManageUpdateParamsSchema = z.strictObject({
  id,
  patch: boundedRecord(
    z
      .record(
        z.string(),
        canopyJsonValueSchemaWithin(AUTOMATION_MANAGE_UPDATE_FIELD_MAX_BYTES),
      )
      .refine(fitsUpdate, { message: 'Expected a smaller update' }),
    AUTOMATION_MANAGE_MAX_FIELDS,
  ),
  callerTicket: z.uuid(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AutomationManageRunNowParamsSchema = z.strictObject({
  id,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AutomationManageMoveScheduleParamsSchema = z.strictObject({
  id,
  to: z.enum(['cloud', 'local']),
  destination: canopyJsonValueSchemaWithin(64 * 1024).optional(),
  models: canopyJsonValueSchemaWithin(256 * 1024).optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AUTOMATION_MANAGE_INSTALL_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
export const AutomationManageInstallSharedParamsSchema = z.strictObject({
  request: boundedRecord(
    z.record(
      z.string(),
      canopyJsonValueSchemaWithin(AUTOMATION_MANAGE_INSTALL_REQUEST_MAX_BYTES),
    ),
    AUTOMATION_MANAGE_MAX_FIELDS,
  ),
  existingAutomationId: id.optional(),
  callerTicket,
  _meta: CanopyRequestMetadataSchema.optional(),
});
export const AutomationManageInstallCapabilityPackageParamsSchema =
  z.strictObject({
    request: boundedRecord(
      z.record(z.string(), canopyJsonValueSchemaWithin(1024 * 1024)),
      AUTOMATION_MANAGE_MAX_FIELDS,
    ),
    _meta: CanopyRequestMetadataSchema.optional(),
  });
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
export type AutomationManageWorkflowListParams = z.output<
  typeof AutomationManageWorkflowListParamsSchema
>;
export type AutomationManageCreateParams = z.output<
  typeof AutomationManageCreateParamsSchema
>;
export type AutomationManageDeleteParams = z.output<
  typeof AutomationManageDeleteParamsSchema
>;
export type AutomationManageSetEnabledParams = z.output<
  typeof AutomationManageSetEnabledParamsSchema
>;
export type AutomationManageUpdateParams = z.output<
  typeof AutomationManageUpdateParamsSchema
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
    'core.automation.manage.workflow.list': defineCanopyQuery({
      ...query,
      params: AutomationManageWorkflowListParamsSchema,
      result: SchedulableWorkflowsSchema,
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
    'core.automation.manage.setEnabled': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageSetEnabledParamsSchema,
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
    'core.automation.manage.update': defineCanopyInstruction({
      ...instruction,
      params: AutomationManageUpdateParamsSchema,
      result: AutomationManageResultSchema,
    }),
  });

export const AutomationManageChangeSchema = z.strictObject({
  revision: AutomationManageRevisionSchema,
});
export type AutomationManageChange = z.output<
  typeof AutomationManageChangeSchema
>;
export const AutomationManageChangesOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(256),
  acceptedCursor: z.null(),
});

export const CORE_AUTOMATION_MANAGE_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.automation.manage.changes': defineCanopyStream({
      ...query,
      params: z.strictObject({
        cursor: z.null().optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      openResult: AutomationManageChangesOpenResultSchema,
      item: AutomationManageChangeSchema,
      end: CanopyStreamEndSchema.extend({
        error: query.error.nullable(),
      }),
    }),
  });
