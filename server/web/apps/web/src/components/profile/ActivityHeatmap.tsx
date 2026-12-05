import type { JSX } from 'react';
import type { PublicProfileHeatmapDay } from '@canopy/protocol/profile';
import { ActivityHeatmapCell } from '@canopy/ui-shared/components/ActivityHeatmapCell';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

/** One rendered heatmap square. `null` cells are leading-week padding. */
export interface HeatmapCell {
  date: string;
  count: number;
  /** Quartile intensity, 0 (none) through 4 (most). */
  level: 0 | 1 | 2 | 3 | 4;
}

export interface HeatmapModel {
  /** Column-major weeks; each week is 7 rows (Sun..Sat), null = padding. */
  weeks: (HeatmapCell | null)[][];
  total: number;
  max: number;
}

/** UTC weekday (0=Sun) of a `YYYY-MM-DD` day, parsed as UTC midnight. */
function utcWeekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function levelFor(count: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || max <= 0) {
    return 0;
  }
  const ratio = count / max;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

/**
 * Pure bucketizer: turn the sequential daily counts into GitHub-style week
 * columns with quartile intensity levels. Leading cells are padded with `null`
 * so the first column starts on Sunday. Exported for unit testing.
 */
export function bucketizeHeatmap(
  days: PublicProfileHeatmapDay[],
): HeatmapModel {
  let max = 0;
  let total = 0;
  for (const day of days) {
    total += day.count;
    if (day.count > max) {
      max = day.count;
    }
  }

  const cells: (HeatmapCell | null)[] = [];
  if (days.length > 0) {
    const leading = utcWeekday(days[0].date);
    for (let i = 0; i < leading; i += 1) {
      cells.push(null);
    }
  }
  for (const day of days) {
    cells.push({
      date: day.date,
      count: day.count,
      level: levelFor(day.count, max),
    });
  }
  while (cells.length % 7 !== 0) {
    cells.push(null);
  }

  const weeks: (HeatmapCell | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) {
    weeks.push(cells.slice(i, i + 7));
  }
  return { weeks, total, max };
}

interface ActivityHeatmapProps {
  days: PublicProfileHeatmapDay[];
}

/**
 * Dependency-free contribution heatmap: 53 week-columns × 7 day-rows, quartile
 * intensity off the accent token, a Less → More legend, and a muted UTC note.
 * All colors come from semantic tokens so it reads correctly in light/dark.
 */
export function ActivityHeatmap({ days }: ActivityHeatmapProps): JSX.Element {
  const model = bucketizeHeatmap(days);
  return (
    <Surface
      gap="group"
      as="section"
      variant="base"
      corner="16"
      padding="roomy"
      data-testid="public-profile-heatmap"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-m font-semibold fg-primary">Activity</h2>
        <span className="text-xs fg-secondary">
          {model.total.toLocaleString('en-US')} agent turns in the last year
        </span>
      </div>
      {/* Fluid grid: the week columns share the full width as equal fractions
          and the day cells stay square via `aspect-square`, so the heatmap
          fills any container width (mobile → wide) instead of a fixed size. */}
      <div
        className="grid gap-0.5 sm:gap-1"
        style={{
          gridTemplateColumns: `repeat(${model.weeks.length}, minmax(0, 1fr))`,
        }}
        role="img"
        aria-label="Contribution activity over the last year"
      >
        {model.weeks.map((week, weekIndex) => (
          <div key={weekIndex} className="flex flex-col gap-0.5 sm:gap-1">
            {week.map((cell, dayIndex) =>
              cell ? (
                <ActivityHeatmapCell
                  key={cell.date}
                  title={`${cell.count} on ${cell.date}`}
                  level={cell.level}
                />
              ) : (
                <span
                  key={`pad-${weekIndex}-${dayIndex}`}
                  className="aspect-square w-full"
                />
              ),
            )}
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between">
        <span className="text-xs fg-secondary">UTC days</span>
        <div className="flex items-center gap-1 text-xs fg-secondary">
          <span>Less</span>
          {([0, 1, 2, 3, 4] as const).map((level) => (
            <ActivityHeatmapCell key={level} level={level} legend />
          ))}
          <span>More</span>
        </div>
      </div>
    </Surface>
  );
}
