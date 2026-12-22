import type { BotScheduleRow } from '@canopy/protocol/bots/bot-schedules';
import type { BotSchedulesState } from './BotSchedulesPanel';

/**
 * A Bot's schedules with a run still ahead, soonest first (CAN-10633). None
 * while the schedules load or can't be read; the Bot's settings show why.
 */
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
