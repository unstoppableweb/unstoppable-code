import type { AutomationStore } from '@canopy/core-runtime/node/automation/module';
import {
  storedActivities,
  type StoredActivity,
} from '@canopy/core-runtime/node/automation/scheduler';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import { savedScheduleText } from './schedule-senders';

export type ScheduledRun = NonNullable<
  ChatTurnLaunchAttemptRecord['scheduledRun']
>;

export type ScheduledStanding = 'stands' | 'unread' | { readonly ends: string };

export type ScheduledStandingReader = (
  scheduleId: string,
  run: ScheduledRun,
) => Promise<ScheduledStanding>;

export const SCHEDULE_ENDS = {
  deleted:
    "This scheduled message wasn't sent, because its schedule was deleted.",
  off: "This scheduled message wasn't sent, because its schedule was turned off.",
  changed:
    "This scheduled message wasn't sent, because its schedule or its text changed.",
  failed:
    "This scheduled message wasn't sent, because its workflow run failed.",
  canceled:
    "This scheduled message wasn't sent, because its workflow run was canceled.",
  no_run:
    "This scheduled message wasn't sent, because the record of its workflow run is gone.",
} as const;

export interface ScheduledStandingOptions {
  readonly automations: Pick<AutomationStore, 'get'>;
  readonly workflow: (pipelineId: string) => object | 'gone';
  readonly runStatus: (runId: string) => Promise<string | undefined>;
  readonly limitMs?: number;
}

export const SCHEDULE_UNREAD_RETRY_MS = 15_000;
const READ_LIMIT_MS = 10_000;

function changedSince(
  activity: StoredActivity,
  run: ScheduledRun,
  workflow: ScheduledStandingOptions['workflow'],
): keyof typeof SCHEDULE_ENDS | undefined {
  const { schedule, action } = activity;
  const firesOnce = isRecord(schedule) && schedule.kind === 'one_time';
  if (!firesOnce && activity.enabled !== true) return 'off';
  const pipelineId = isRecord(action) ? action.pipelineId : undefined;
  const pipeline =
    typeof pipelineId === 'string' ? workflow(pipelineId) : 'gone';
  const now =
    pipeline === 'gone' ? undefined : savedScheduleText(activity, pipeline);
  return now?.saved === run.saved && now.workflow === run.workflow
    ? undefined
    : 'changed';
}

function runEnded(
  status: unknown,
): Extract<keyof typeof SCHEDULE_ENDS, 'failed' | 'canceled'> | undefined {
  switch (status) {
    case 'failure':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'discarded':
      return 'canceled';
    default:
      return undefined;
  }
}

const statusInList = (
  recentRuns: readonly unknown[],
  runId: string,
): unknown => {
  const recorded = recentRuns.find((row) => isRecord(row) && row.id === runId);
  return isRecord(recorded) ? recorded.status : undefined;
};

export type RunCanceledReader = (runId: string) => Promise<boolean>;

export const createRunCanceledReader =
  (
    options: Pick<
      ScheduledStandingOptions,
      'automations' | 'runStatus' | 'limitMs'
    >,
  ): RunCanceledReader =>
  async (runId) => {
    const ended = runEnded(await options.runStatus(runId));
    if (ended) return ended === 'canceled';
    const { state } = await options.automations.get(
      AbortSignal.timeout(options.limitMs ?? READ_LIMIT_MS),
    );
    return (
      runEnded(statusInList(state?.recentRuns ?? [], runId)) === 'canceled'
    );
  };

export function createScheduledStanding(
  options: ScheduledStandingOptions,
): ScheduledStandingReader {
  return async (scheduleId, run) => {
    try {
      const { state } = await options.automations.get(
        AbortSignal.timeout(options.limitMs ?? READ_LIMIT_MS),
      );
      const activity =
        state && storedActivities(state).find(({ id }) => id === scheduleId);
      if (!state || !activity) return { ends: SCHEDULE_ENDS.deleted };
      const changed = changedSince(activity, run, options.workflow);
      if (changed) return { ends: SCHEDULE_ENDS[changed] };
      const status = await options.runStatus(run.runId);
      const recordedStatus = statusInList(state.recentRuns, run.runId);
      const ended = runEnded(status) ?? runEnded(recordedStatus);
      if (ended) return { ends: SCHEDULE_ENDS[ended] };
      return status === undefined && recordedStatus === undefined
        ? { ends: SCHEDULE_ENDS.no_run }
        : 'stands';
    } catch {
      return 'unread';
    }
  };
}
