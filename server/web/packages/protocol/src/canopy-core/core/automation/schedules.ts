import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import {
  CORE_AUTOMATION_SKIP_REASONS,
  CoreAutomationRunStatusSchema,
} from './runs';

export const CORE_AUTOMATION_SCHEDULE_READ_GRANT =
  'core.automation.schedule.read';

export const CORE_AUTOMATION_SCHEDULE_ERROR_CODES = {
  loggedOut: 'core.automation.schedule.loggedOut',
  accountUnavailable: 'core.automation.schedule.accountUnavailable',
  organizationUnknown: 'core.automation.schedule.organizationUnknown',
  unreadable: 'core.automation.unreadable',
} as const;

export const CORE_AUTOMATION_SCHEDULE_MAX_ROWS = 10_000;
export const CORE_AUTOMATION_SCHEDULE_NAME_MAX = 512;

const CRON_FIELD_LETTERS =
  'SUN|MON|TUE|WED|THU|FRI|SAT|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC';
const instant = z.iso.datetime();

export const CoreAutomationScheduleTimingSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cron'),
    expression: z
      .string()
      .max(128)
      .regex(
        new RegExp(
          `^(?:[\\d*,/?-]|${CRON_FIELD_LETTERS})+(?: (?:[\\d*,/?-]|${CRON_FIELD_LETTERS})+){4,5}$`,
          'i',
        ),
      ),
  }),
  z.strictObject({ kind: z.literal('one_time'), runAt: instant }),
  z.strictObject({ kind: z.literal('other') }),
]);
export type CoreAutomationScheduleTiming = z.output<
  typeof CoreAutomationScheduleTimingSchema
>;

export const CoreAutomationScheduleLastRunSchema = z.strictObject({
  status: CoreAutomationRunStatusSchema,
  at: instant,
  skipReason: z.enum(CORE_AUTOMATION_SKIP_REASONS).optional(),
});
export type CoreAutomationScheduleLastRun = z.output<
  typeof CoreAutomationScheduleLastRunSchema
>;

export const CoreAutomationScheduleSchema = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().max(CORE_AUTOMATION_SCHEDULE_NAME_MAX),
  enabled: z.boolean(),
  timing: CoreAutomationScheduleTimingSchema,
  nextRunAt: instant.optional(),
  lastRun: CoreAutomationScheduleLastRunSchema.optional(),
});
export type CoreAutomationSchedule = z.output<
  typeof CoreAutomationScheduleSchema
>;

export const CORE_AUTOMATION_SCHEDULE_LEFT_OUT = [
  'owner_unknown',
  'cloud',
] as const;

export const CoreAutomationScheduleListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const CoreAutomationScheduleListResultSchema = z.strictObject({
  schedules: z
    .array(CoreAutomationScheduleSchema)
    .max(CORE_AUTOMATION_SCHEDULE_MAX_ROWS),
  leftOut: z
    .array(z.enum(CORE_AUTOMATION_SCHEDULE_LEFT_OUT))
    .max(CORE_AUTOMATION_SCHEDULE_LEFT_OUT.length),
});
export type CoreAutomationScheduleListResult = z.output<
  typeof CoreAutomationScheduleListResultSchema
>;

export const CORE_AUTOMATION_SCHEDULE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.automation.schedule.list': defineCanopyQuery({
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      params: CoreAutomationScheduleListParamsSchema,
      result: CoreAutomationScheduleListResultSchema,
      error: inherentOperationErrorSchema([
        CORE_AUTOMATION_SCHEDULE_ERROR_CODES.loggedOut,
        CORE_AUTOMATION_SCHEDULE_ERROR_CODES.accountUnavailable,
        CORE_AUTOMATION_SCHEDULE_ERROR_CODES.organizationUnknown,
        CORE_AUTOMATION_SCHEDULE_ERROR_CODES.unreadable,
      ]),
      idempotency: 'inherent',
      requiredGrants: [CORE_AUTOMATION_SCHEDULE_READ_GRANT],
    }),
  });
