import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { AUTOMATION_EXECUTION_LOCATIONS } from '../../../automations';
import { inherentOperationErrorSchema } from '../shared';

/*
 * Automation run archive reads (`core.automation.run.list`, CAN-9910 S8).
 * Served read-only by core-daemon from `<data>/automation-runs/<activityId>.jsonl`
 * while AutomationsService stays in Electron main until Lanes 2/3 land.
 */

export const AUTOMATION_GRANTS = {
  read: 'core.automation.read',
} as const;

export const AUTOMATION_RUN_ARCHIVE_DEFAULT_PAGE_SIZE = 50;
export const AUTOMATION_RUN_ARCHIVE_MAX_PAGE_SIZE = 200;

export const CORE_AUTOMATION_RUN_STATUSES = [
  'running',
  'success',
  'failure',
  'skipped',
  'canceled',
  'missed',
] as const;

export const CORE_AUTOMATION_RUN_TRIGGERS = [
  'scheduled',
  'manual',
  'catch_up',
] as const;

export const CORE_AUTOMATION_SKIP_REASONS = [
  'if_command_exit',
  'idempotency',
  'already_running',
  // CAN-9910 A1 (Q2): due while no desktop was attached to core-daemon.
  'host_unavailable',
] as const;

/**
 * CAN-9910 A1 (Q2/Q4, provisional until Nick decides): the run history text
 * of an occurrence skipped as `host_unavailable`. One edit changes it.
 */
export const AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE =
  'The app was not running when this was due, so it was skipped.';

export const CORE_AUTOMATION_FAILURE_REASONS = [
  'workflow_limit',
  'memory_pressure',
  'access_removed',
  'service_unavailable',
  'artifact_not_published',
  // CAN-5727: the run's agent was refused because its AI Credits ran out.
  'no_credits',
] as const;

export const CORE_AUTOMATION_IDEMPOTENCY_SCOPES = ['global', 'self'] as const;

export const CoreAutomationRunStatusSchema = z.enum(
  CORE_AUTOMATION_RUN_STATUSES,
);
export const CoreAutomationRunTriggerSchema = z.enum(
  CORE_AUTOMATION_RUN_TRIGGERS,
);

export const CoreAutomationRunTargetSchema = z.strictObject({
  workspaceId: z.string().optional(),
  worktreeId: z.string().optional(),
  chatId: z.string().optional(),
  repoId: z.string().optional(),
});

export const CoreAutomationRunResultSchema = z.strictObject({
  appAdvisorChatId: z.string().optional(),
  standaloneChatId: z.string().optional(),
  projectId: z.string().optional(),
  worktreeId: z.string().optional(),
  chatId: z.string().optional(),
  userMessageId: z.string().optional(),
  pipelineExecutionId: z.string().optional(),
});

export const CoreAutomationRunRecordSchema = z.strictObject({
  executionContext: z.string().optional(),
  id: z.string(),
  activityId: z.string(),
  activityName: z.string(),
  scheduledFor: z.string(),
  manual: z.boolean(),
  trigger: CoreAutomationRunTriggerSchema.optional(),
  executionLocation: z.enum(AUTOMATION_EXECUTION_LOCATIONS).optional(),
  status: CoreAutomationRunStatusSchema,
  startedAt: z.string(),
  completedAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  recovered: z.boolean().optional(),
  usageResumeRevision: z.string().optional(),
  cancellable: z.boolean().optional(),
  target: CoreAutomationRunTargetSchema.optional(),
  ifCommandOutput: z.string().optional(),
  ifCommandError: z.string().optional(),
  omittedCount: z.int().min(1).optional(),
  missedOccurrencesTruncated: z.boolean().optional(),
  error: z.string().optional(),
  failureReason: z.enum(CORE_AUTOMATION_FAILURE_REASONS).optional(),
  result: CoreAutomationRunResultSchema.optional(),
  skipReason: z.enum(CORE_AUTOMATION_SKIP_REASONS).optional(),
  idempotencyKey: z.string().optional(),
  idempotencyScope: z.enum(CORE_AUTOMATION_IDEMPOTENCY_SCOPES).optional(),
});

export const CoreAutomationRunListParamsSchema = z.strictObject({
  activityId: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/),
  cursor: z.string().min(1).max(1024).optional(),
  limit: z.int().min(1).max(AUTOMATION_RUN_ARCHIVE_MAX_PAGE_SIZE).optional(),
  statuses: z.array(CoreAutomationRunStatusSchema).max(10).optional(),
  triggers: z.array(CoreAutomationRunTriggerSchema).max(10).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreAutomationRunListResultSchema = z.strictObject({
  runs: z.array(CoreAutomationRunRecordSchema),
  nextCursor: z.string().nullable(),
  totalCount: z.int().nonnegative(),
});

export const CORE_AUTOMATION_RUN_ERROR_CODES = [
  'core.automation.invalidCursor',
  'core.automation.cursorExpired',
] as const;

export const CORE_AUTOMATION_RUN_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.automation.run.list': defineCanopyQuery({
      plane: 'core',
      domain: 'automation',
      // 2: `host_unavailable` skip reason (CAN-9910 A1).
      // 3: `service_unavailable` failure reason (CAN-10252).
      // 4: `artifact_not_published` failure reason (CAN-10634).
      // 5: `no_credits` failure reason (CAN-5727).
      version: 5,
      placement: 'core-only',
      params: CoreAutomationRunListParamsSchema,
      result: CoreAutomationRunListResultSchema,
      error: inherentOperationErrorSchema(CORE_AUTOMATION_RUN_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: [AUTOMATION_GRANTS.read],
    }),
  },
);

export type CoreAutomationRunStatus = z.output<
  typeof CoreAutomationRunStatusSchema
>;
export type CoreAutomationRunTrigger = z.output<
  typeof CoreAutomationRunTriggerSchema
>;
export type CoreAutomationRunRecord = z.output<
  typeof CoreAutomationRunRecordSchema
>;
export type CoreAutomationRunListParams = z.output<
  typeof CoreAutomationRunListParamsSchema
>;
export type CoreAutomationRunListResult = z.output<
  typeof CoreAutomationRunListResultSchema
>;
