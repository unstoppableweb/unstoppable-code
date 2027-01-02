import {
  CORE_AUTOMATION_SCHEDULE_ERROR_CODES,
  type CoreAutomationScheduleListResult,
} from '@canopy/protocol/canopy-core';

export interface ServiceScheduledRun {
  readonly id: string;
  readonly name: string;
  readonly nextRunAt: string;
  readonly overdue: boolean;
}

export type ServiceNextRunUnreadReason =
  | 'not_running'
  | 'not_service'
  | 'unreadable'
  | 'changed'
  | 'unsupported'
  | 'logged_out'
  | 'account_unavailable'
  | 'organization_unknown'
  | 'schedules_unreadable';

export type ServiceNextRun =
  | {
      readonly kind: 'read';
      readonly next: ServiceScheduledRun | null;
      readonly upcoming: ServiceScheduledRun | null;
      readonly leftOut: CoreAutomationScheduleListResult['leftOut'];
    }
  | {
      readonly kind: 'unread';
      readonly reason: ServiceNextRunUnreadReason;
    };

export function nextScheduledRun(
  { schedules, leftOut }: CoreAutomationScheduleListResult,
  now: number,
): ServiceNextRun {
  let next: ServiceScheduledRun | null = null;
  let upcoming: ServiceScheduledRun | null = null;
  for (const { id, name, enabled, nextRunAt } of schedules) {
    if (!enabled || nextRunAt === undefined) continue;
    const at = Date.parse(nextRunAt);
    const run = { id, name, nextRunAt, overdue: at <= now };
    if (next === null || at < Date.parse(next.nextRunAt)) next = run;
    if (
      !run.overdue &&
      (upcoming === null || at < Date.parse(upcoming.nextRunAt))
    )
      upcoming = run;
  }
  return { kind: 'read', next, upcoming, leftOut };
}

export function nextRunUnreadReason(failure: {
  readonly kind: string;
  readonly code?: string | undefined;
}): ServiceNextRunUnreadReason {
  switch (failure.code) {
    case CORE_AUTOMATION_SCHEDULE_ERROR_CODES.loggedOut:
      return 'logged_out';
    case CORE_AUTOMATION_SCHEDULE_ERROR_CODES.accountUnavailable:
      return 'account_unavailable';
    case CORE_AUTOMATION_SCHEDULE_ERROR_CODES.organizationUnknown:
      return 'organization_unknown';
    case CORE_AUTOMATION_SCHEDULE_ERROR_CODES.unreadable:
      return 'schedules_unreadable';
    default:
      return failure.kind === 'capability_unavailable'
        ? 'unsupported'
        : 'unreadable';
  }
}
