import { createHash } from 'node:crypto';
import {
  AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE,
  type CoreAutomationRunRecord,
} from '@canopy/protocol/canopy-core';
import { creditsHoldIsCurrent } from '@canopy/protocol/automations/credits-hold';
import { isUsageResumeCheck } from '@canopy/protocol/automations';
import { advanceOccurrence, type OccurrenceActivity } from './occurrences';
import type { AutomationStore } from './store';
import {
  commitStoredState,
  savedNextRun,
  storedActivities,
  type StoredActivity,
  type StoredState,
} from './scheduler';
import { unsupportedRunHolds } from './supported-kind';

function isUsageCheck(activity: StoredActivity): boolean {
  const { action } = activity;
  return (
    typeof action === 'object' &&
    action !== null &&
    isUsageResumeCheck({
      type: Reflect.get(action, 'type'),
      resumeWhen: Reflect.get(action, 'resumeWhen'),
    })
  );
}

function skippedRunId(activityId: string, scheduledFor: string): string {
  return `unavailable-${createHash('sha256')
    .update(JSON.stringify([activityId, scheduledFor]))
    .digest('hex')}`;
}

function occurrenceOf(activity: StoredActivity): OccurrenceActivity {
  const { schedule } = activity;
  const kind: unknown = isRecord(schedule) ? schedule.kind : undefined;
  return {
    schedule: {
      kind: typeof kind === 'string' ? kind : '',
      expression: isRecord(schedule) ? schedule.expression : undefined,
    },
  };
}

export function hostUnavailableSkip(
  activity: StoredActivity,
  recentRuns: readonly unknown[],
  now: number,
  error?: string,
): { activity: StoredActivity; run?: CoreAutomationRunRecord } | undefined {
  const next = savedNextRun(activity);
  const scheduledFor = activity.nextRunAt;
  if (
    next === undefined ||
    next > now ||
    typeof scheduledFor !== 'string' ||
    isUsageCheck(activity)
  )
    return undefined;
  const moved: StoredActivity = { ...activity };
  advanceOccurrence(moved, occurrenceOf(activity), scheduledFor, new Date(now));
  if (creditsHoldIsCurrent(activity)) return { activity: moved };
  const id = skippedRunId(activity.id, scheduledFor);
  if (recentRuns.some((row) => isRecord(row) && row.id === id))
    return { activity: moved };
  const at = new Date(now).toISOString();
  return {
    activity: moved,
    run: {
      id,
      activityId: activity.id,
      activityName:
        typeof activity.name === 'string' ? activity.name : activity.id,
      scheduledFor,
      manual: false,
      trigger: 'scheduled',
      executionLocation: 'local',
      status: 'skipped',
      ...(error === undefined && { skipReason: 'host_unavailable' as const }),
      error: error ?? AUTOMATION_HOST_UNAVAILABLE_SKIP_MESSAGE,
      startedAt: at,
      completedAt: at,
    },
  };
}

export async function skipWhileHostUnavailable(
  store: AutomationStore,
  revision: string | null,
  state: StoredState,
  now: number,
  stillDetached: () => boolean,
  signal: AbortSignal,
): Promise<'done' | 'attached'> {
  const runs: CoreAutomationRunRecord[] = [];
  const byId = new Map<string, StoredActivity>();
  for (const activity of storedActivities(state)) {
    if (unsupportedRunHolds(activity)) continue;
    const skip = hostUnavailableSkip(activity, state.recentRuns, now);
    if (!skip) continue;
    byId.set(activity.id, skip.activity);
    if (skip.run) runs.push(skip.run);
  }
  if (byId.size === 0) return 'done';
  if (!stillDetached()) return 'attached';
  for (const run of runs) await store.append(run, signal);
  await commitStoredState(
    store,
    revision,
    state,
    {
      activities: state.activities.map((row) => {
        const id = isRecord(row) ? row.id : undefined;
        return (typeof id === 'string' && byId.get(id)) || row;
      }),
      recentRuns: [...runs, ...state.recentRuns],
    },
    signal,
  );
  return 'done';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
