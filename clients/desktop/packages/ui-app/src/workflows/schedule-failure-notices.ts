import { useEffect, useRef } from 'react';

export const SCHEDULE_FAILURE_STREAK_THRESHOLD = 3;

export interface ScheduleFailureStreakSource {
  readonly id: string;
  readonly name: string;
  readonly failureCount: number;
  readonly failureStreakStartedAt?: string;
  readonly lastResult?: { readonly message?: string };
}

export interface ScheduleFailureNotice {
  readonly key: string;
  readonly scheduleId: string;
  readonly workflowName: string;
  readonly failureCount: number;
  readonly error?: string;
}

export interface ScheduleFailureNoticeReceipts {
  hasShown(key: string): boolean;
  markShown(key: string): void;
}

export const SCHEDULE_FAILING_BADGE_LABEL = 'Failing';

export const SCHEDULE_FAILURE_NOTICE_ACTION_LABEL = 'Open workflow';

export function isScheduleFailing(
  schedule: Pick<ScheduleFailureStreakSource, 'failureCount'>,
): boolean {
  return schedule.failureCount >= SCHEDULE_FAILURE_STREAK_THRESHOLD;
}

export function scheduleFailureNotices(
  schedules: readonly ScheduleFailureStreakSource[],
): ScheduleFailureNotice[] {
  return schedules.flatMap((schedule) => {
    const since = schedule.failureStreakStartedAt;
    if (!isScheduleFailing(schedule) || since === undefined || since === '')
      return [];
    const error = schedule.lastResult?.message?.trim();
    return [
      {
        key: `${schedule.id}:${since}`,
        scheduleId: schedule.id,
        workflowName: schedule.name,
        failureCount: schedule.failureCount,
        ...(error ? { error } : {}),
      },
    ];
  });
}

export function scheduleFailureNoticeTitle(
  notice: ScheduleFailureNotice,
): string {
  return `${notice.workflowName} failed ${String(notice.failureCount)} runs in a row`;
}

export function scheduleFailureNoticeMessage(
  notice: ScheduleFailureNotice,
): string {
  return notice.error ?? 'Open the workflow to see its runs.';
}

const RECEIPTS_MAX = 200;

export function localScheduleFailureNoticeReceipts(
  storageKey: string,
  onError?: (error: unknown) => void,
): ScheduleFailureNoticeReceipts {
  const read = (): string[] => {
    try {
      const value: unknown = JSON.parse(
        globalThis.localStorage?.getItem(storageKey) ?? '[]',
      );
      return Array.isArray(value)
        ? value.filter((key): key is string => typeof key === 'string')
        : [];
    } catch (error) {
      onError?.(error);
      return [];
    }
  };
  return {
    hasShown: (key) => read().includes(key),
    markShown: (key) => {
      const keys = [...read().filter((entry) => entry !== key), key];
      try {
        globalThis.localStorage?.setItem(
          storageKey,
          JSON.stringify(keys.slice(-RECEIPTS_MAX)),
        );
      } catch (error) {
        onError?.(error);
      }
    },
  };
}

export function useScheduleFailureNotices({
  schedules,
  receipts,
  notify,
}: {
  readonly schedules: readonly ScheduleFailureStreakSource[];
  readonly receipts: ScheduleFailureNoticeReceipts;
  readonly notify: (notice: ScheduleFailureNotice) => void;
}): void {
  const delivered = useRef(new Set<string>());
  const notifyRef = useRef(notify);
  useEffect(() => {
    notifyRef.current = notify;
  });
  useEffect(() => {
    for (const notice of scheduleFailureNotices(schedules)) {
      if (delivered.current.has(notice.key)) continue;
      delivered.current.add(notice.key);
      if (receipts.hasShown(notice.key)) continue;
      receipts.markShown(notice.key);
      notifyRef.current(notice);
    }
  }, [receipts, schedules]);
}
