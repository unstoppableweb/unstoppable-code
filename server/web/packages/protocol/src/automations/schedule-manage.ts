import { z } from 'zod';
import { CoreAutomationScheduleTimingSchema } from '../canopy-core/core/automation/schedules';
import {
  DAEMON_SCHEDULE_UNSUPPORTED_REASONS,
  type DaemonScheduleUnsupportedReason,
} from './schedule-rules';

const nonBlank = z.string().refine((value) => value.trim().length > 0);

export const AUTOMATION_REQUEST_OBJECT_ERROR =
  'Automation request must be an object.';
export const AUTOMATION_NAME_ERROR =
  'Automation name must be a non-empty string.';
export const AUTOMATION_ENABLED_ERROR =
  'Automation enabled, when provided, must be a boolean.';

const LocalCronScheduleSchema = z.strictObject({
  kind: z.literal('cron'),
  expression: z.string(),
  timezone: z.literal('local'),
});
const LocalOneTimeScheduleSchema = z.strictObject({
  kind: z.literal('one_time'),
  runAt: z.string(),
  timezone: z.literal('local'),
});

const supportedActionFields = {
  type: z.literal('worktree_pipeline'),
  pipelineSource: z.literal('user'),
  pipelineId: nonBlank,
  pipelineName: z.string().optional(),
  inputs: z.record(z.string(), z.string()).optional(),
};

export const SupportedScheduleCreateSchema = z.strictObject({
  name: nonBlank,
  enabled: z.boolean().optional(),
  schedule: z.discriminatedUnion('kind', [
    LocalCronScheduleSchema,
    LocalOneTimeScheduleSchema,
  ]),
  action: z.union([
    z.strictObject({
      ...supportedActionFields,
      target: z.strictObject({ kind: z.literal('global') }),
      workspaceId: z.string().optional(),
    }),
    z.strictObject({
      ...supportedActionFields,
      target: z.strictObject({ kind: z.literal('task'), taskId: nonBlank }),
      workspaceId: nonBlank,
    }),
  ]),
});
export type SupportedScheduleCreate = z.output<
  typeof SupportedScheduleCreateSchema
>;

export const AUTOMATION_MANAGE_NEEDS_DESKTOP_REASONS = [
  ...DAEMON_SCHEDULE_UNSUPPORTED_REASONS,
  'unsupported_request',
  'owned_workflow',
  'workflow_page',
] as const;
export type AutomationManageNeedsDesktopReason =
  (typeof AUTOMATION_MANAGE_NEEDS_DESKTOP_REASONS)[number];

export const AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE =
  'core.automation.manage.needsDesktop';
export const AUTOMATION_MANAGE_NEEDS_DESKTOP_MESSAGE =
  'Open the desktop app to make this change.';
export const AUTOMATION_MANAGE_APP_OPEN_MESSAGE =
  "This can't be done from a paired device. Use the desktop app.";

export const PAIRED_SCHEDULE_UNPAIRED_MESSAGE =
  "This schedule was made from a device that isn't paired with this computer now. Make the schedule again on this computer.";
export const PAIRED_SCHEDULE_PROJECT_MESSAGE =
  "This schedule was made from a paired device that isn't approved for every project its workflow uses now. Make the schedule again on this computer.";
export const PAIRED_SCHEDULE_UNREADABLE_MESSAGE =
  "This schedule was made from a paired device, and the projects its workflow uses couldn't be checked.";
export const PAIRED_RUN_STOPPED_DEVICE_MESSAGE =
  "This run was stopped because the paired device that made its schedule can't use this computer now.";
export const PAIRED_RUN_STOPPED_PROJECT_MESSAGE =
  "This run was stopped because the paired device that made its schedule isn't approved for the run's project now.";

export const AutomationManageNeedsDesktopDetailsSchema = z.object({
  reason: z.string(),
});

export interface AutomationManageNeedsDesktopError {
  readonly kind: 'failed_precondition';
  readonly code: typeof AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE;
  readonly message:
    | typeof AUTOMATION_MANAGE_NEEDS_DESKTOP_MESSAGE
    | typeof AUTOMATION_MANAGE_APP_OPEN_MESSAGE;
  readonly details: { readonly reason: AutomationManageNeedsDesktopReason };
  readonly retry: { readonly kind: 'never' };
}

export function automationManageNeedsDesktop(
  reason: AutomationManageNeedsDesktopReason,
  appOpen = false,
): AutomationManageNeedsDesktopError {
  return {
    kind: 'failed_precondition',
    code: AUTOMATION_MANAGE_NEEDS_DESKTOP_CODE,
    message: appOpen
      ? AUTOMATION_MANAGE_APP_OPEN_MESSAGE
      : AUTOMATION_MANAGE_NEEDS_DESKTOP_MESSAGE,
    details: { reason },
    retry: { kind: 'never' },
  };
}

export const SCHEDULABLE_WORKFLOWS_MAX = 500;
export const SCHEDULABLE_WORKFLOWS_MAX_BYTES = 1024 * 1024;
export const SCHEDULABLE_WORKFLOW_NAME_MAX = 512;

const SCHEDULABLE_WORKFLOW_TARGETS = ['computer', 'task'] as const;

const SchedulableWorkflowPickerSchema = z.enum([
  'project',
  'task',
  'chat',
  'bot',
]);

const ServedSchedulableWorkflowInputSchema = z.strictObject({
  name: z.string(),
  type: z.enum(['string', 'boolean', 'number', 'choice', 'json']),
  required: z.boolean(),
  description: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  'hint-hide-ui-option': z.boolean().optional(),
  'hint-picker': SchedulableWorkflowPickerSchema.optional(),
});
export type ServedSchedulableWorkflowInput = z.output<
  typeof ServedSchedulableWorkflowInputSchema
>;

export const ServedSchedulableWorkflowSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1).max(SCHEDULABLE_WORKFLOW_NAME_MAX),
  targets: z.array(z.enum(SCHEDULABLE_WORKFLOW_TARGETS)).min(1),
  inputs: z.array(ServedSchedulableWorkflowInputSchema),
});
export type ServedSchedulableWorkflow = z.output<
  typeof ServedSchedulableWorkflowSchema
>;

const readableInputFacts = {
  description: z.string().optional().catch(undefined),
  'hint-hide-ui-option': z.boolean().optional().catch(undefined),
};

const SchedulableWorkflowInputSchema = z.union([
  ServedSchedulableWorkflowInputSchema.extend({
    ...readableInputFacts,
    'hint-picker': SchedulableWorkflowPickerSchema.optional().catch(undefined),
  }).strip(),
  z.object({
    name: z.string(),
    type: z.literal('unknown').catch('unknown'),
    required: z.boolean(),
    ...readableInputFacts,
  }),
]);
export type SchedulableWorkflowInput = z.output<
  typeof SchedulableWorkflowInputSchema
>;

const SchedulableWorkflowSchema = ServedSchedulableWorkflowSchema.extend({
  name: z.string().min(1),
  targets: z
    .array(z.unknown())
    .transform((places) =>
      SCHEDULABLE_WORKFLOW_TARGETS.filter((target) => places.includes(target)),
    ),
  inputs: z.array(SchedulableWorkflowInputSchema),
}).strip();
export type SchedulableWorkflow = z.output<typeof SchedulableWorkflowSchema>;

export const NO_SCHEDULABLE_WORKFLOWS_MESSAGES = {
  no_workflows:
    'There are no workflows for the account and organization this computer is using. Create one there first.',
  needs_task:
    "Your workflows on this computer run in a task. This device can't open a project with a task they can use.",
  organization:
    'Open the desktop app to schedule workflows for your organization.',
  unsupported:
    "Your workflows on this computer can't be scheduled from a paired device. Use the desktop app.",
  unreadable: "Couldn't read your workflows on this computer. Try again.",
} as const;
export type NoSchedulableWorkflowsReason =
  keyof typeof NO_SCHEDULABLE_WORKFLOWS_MESSAGES;

const ReadableSchedulableWorkflowsSchema = z.object({
  workflows: z.array(SchedulableWorkflowSchema),
  taskProjectIds: z.array(z.string().min(1)),
  truncated: z.boolean().optional().catch(true),
  none: z.object({ reason: z.string(), message: z.string() }).optional(),
});
export type SchedulableWorkflows = z.output<
  typeof ReadableSchedulableWorkflowsSchema
>;

export type ServedSchedulableWorkflows = Omit<
  SchedulableWorkflows,
  'workflows' | 'truncated' | 'none'
> & {
  readonly workflows: ServedSchedulableWorkflow[];
  readonly truncated?: true;
  readonly none?: {
    readonly reason: NoSchedulableWorkflowsReason;
    readonly message: string;
  };
};

export const SchedulableWorkflowsSchema =
  ReadableSchedulableWorkflowsSchema.transform(
    (answer): SchedulableWorkflows => {
      const workflows = answer.workflows.filter(
        ({ targets }) => targets.length > 0,
      );
      if (workflows.length === answer.workflows.length) return answer;
      if (workflows.length > 0)
        return { ...answer, workflows, truncated: true };
      return {
        workflows,
        taskProjectIds: [],
        none: {
          reason: 'unsupported',
          message: NO_SCHEDULABLE_WORKFLOWS_MESSAGES.unsupported,
        },
      };
    },
  );

export const RemoteScheduleAddedBySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('person') }),
  z.object({ kind: z.literal('bot'), botId: z.string() }),
  z.object({
    kind: z.literal('agent'),
    projectId: z.string().optional(),
  }),
]);
export type RemoteScheduleAddedBy = z.output<
  typeof RemoteScheduleAddedBySchema
>;

const RemoteScheduleRunStatusSchema = z.enum([
  'running',
  'success',
  'failure',
  'skipped',
  'canceled',
  'missed',
]);

const [CronTimingSchema, OneTimeTimingSchema, OtherTimingSchema] =
  CoreAutomationScheduleTimingSchema.options;
const RemoteScheduleTimingSchema = z.discriminatedUnion('kind', [
  CronTimingSchema.strip(),
  OneTimeTimingSchema.strip(),
  OtherTimingSchema.strip(),
]);

export const RemoteScheduleTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }),
  z.object({
    kind: z.literal('project'),
    projectId: z.string().min(1),
    name: z.string().optional(),
    taskId: z.string().optional(),
  }),
  z.object({ kind: z.literal('other_project') }),
]);
export type RemoteScheduleTarget = z.output<typeof RemoteScheduleTargetSchema>;

export const REMOTE_SCHEDULE_DELETES = [
  'schedule',
  'schedule_and_workflow',
] as const;
export type RemoteScheduleDeletes = (typeof REMOTE_SCHEDULE_DELETES)[number];

export const RemoteScheduleRowSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  enabled: z.boolean(),
  addedBy: RemoteScheduleAddedBySchema.optional().catch(undefined),
  timing: RemoteScheduleTimingSchema.optional().catch(undefined),
  workflowName: z.string().optional(),
  target: RemoteScheduleTargetSchema.optional().catch(undefined),
  nextRunAt: z.string().optional(),
  lastRunStatus: RemoteScheduleRunStatusSchema.optional().catch(undefined),
  deletes: z.enum(REMOTE_SCHEDULE_DELETES).optional().catch(undefined),
  manage: z.union([
    z.literal('supported'),
    z.object({ unsupported: z.string() }),
  ]),
});
export type RemoteScheduleRow = z.output<typeof RemoteScheduleRowSchema>;

export const RemoteScheduleListSchema = z.object({
  ok: z.literal(true),
  timeZone: z.string().min(1).optional(),
  schedules: z.array(RemoteScheduleRowSchema),
});
export type RemoteScheduleList = z.output<typeof RemoteScheduleListSchema>;

export const AUTOMATION_MANAGE_OWNER_FAILURE = 'ownerFailure';

export const RemoteScheduleRunSchema = z.object({
  id: z.string().min(1),
  status: RemoteScheduleRunStatusSchema.optional().catch(undefined),
});

export const RemoteScheduleChangeSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    id: z.string().min(1).optional(),
    run: RemoteScheduleRunSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    id: z.string().min(1).optional(),
  }),
]);
export type RemoteScheduleChange = z.output<typeof RemoteScheduleChangeSchema>;

export type RemoteScheduleKind =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: DaemonScheduleUnsupportedReason;
    };

export function remoteScheduleRow(
  activity: {
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly nextRunAt?: string | undefined;
  },
  facts: {
    readonly kind: RemoteScheduleKind;
    readonly addedBy?: RemoteScheduleAddedBy | undefined;
    readonly timing?: RemoteScheduleRow['timing'];
    readonly workflowName?: string | undefined;
    readonly target?: RemoteScheduleTarget | undefined;
    readonly lastRunStatus?: RemoteScheduleRow['lastRunStatus'];
    readonly deletes?: RemoteScheduleDeletes | undefined;
  },
): RemoteScheduleRow {
  return {
    id: activity.id,
    name: activity.name,
    enabled: activity.enabled,
    ...(facts.addedBy !== undefined && { addedBy: facts.addedBy }),
    ...(facts.timing !== undefined && { timing: facts.timing }),
    ...(facts.workflowName !== undefined && {
      workflowName: facts.workflowName,
    }),
    ...(facts.target !== undefined && { target: facts.target }),
    ...(activity.nextRunAt !== undefined && { nextRunAt: activity.nextRunAt }),
    ...(facts.lastRunStatus !== undefined && {
      lastRunStatus: facts.lastRunStatus,
    }),
    ...(facts.deletes !== undefined && { deletes: facts.deletes }),
    manage: facts.kind.supported
      ? 'supported'
      : { unsupported: facts.kind.reason },
  };
}
