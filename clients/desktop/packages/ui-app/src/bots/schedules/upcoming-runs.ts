import type { BotScheduleRow } from '@canopy/protocol/bots/bot-schedules';
import type { BotSchedulesState } from './BotSchedulesPanel';

export function botUpcomingRuns(
  schedules: BotSchedulesState,
): readonly (BotScheduleRow & { readonly nextRunAt: string })[] {
  if (schedules.status !== 'ok') return [];
  return schedules.rows
    .flatMap((row) =>
      row.nextRunAt !== undefined && Number.isFinite(Date.parse(row.nextRunAt))
        ? [{ ...row, nextRunAt: row.nextRunAt }]
        : [],
    )
    .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt));
}
