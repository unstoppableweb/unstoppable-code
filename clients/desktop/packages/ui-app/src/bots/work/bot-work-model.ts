import {
  BOT_WORK_STATUS_WORDS,
  isBotWorkOpenStatus,
  type BotActiveHours,
  type BotWorkItem,
  type BotWorkStatus,
  type BotWorkUpdate,
} from '@canopy/protocol/canopy-core';
import type { StatusGlyphState } from '@canopy/ui-shared/lib/status-glyph';
import { formatRunClock, formatRunDay } from '../../workflows/workflow-time';

/*
 * The Work panel's pure model: which items a filter shows, how they group
 * by the day they last changed, and the one mapping from an item's status
 * to its word and status glyph.
 */

/** The panel's filter. Done means every closed status. */
export type BotWorkFilter = 'all' | 'open' | 'done';

export const BOT_WORK_FILTERS: readonly BotWorkFilter[] = [
  'all',
  'open',
  'done',
];

const GLYPHS: Readonly<Record<BotWorkStatus, StatusGlyphState>> = {
  active: 'running',
  needs_you: 'needs-you',
  paused: 'paused',
  done: 'done',
  failed: 'failed',
  stopped: 'cancelled',
};

/** The word and status glyph an item's status shows as. */
export function botWorkStatusView(status: BotWorkStatus): {
  readonly word: string;
  readonly glyph: StatusGlyphState;
} {
  return { word: BOT_WORK_STATUS_WORDS[status], glyph: GLYPHS[status] };
}

/** The items a filter shows, the most recently changed first. */
export function filterBotWork(
  items: readonly BotWorkItem[],
  filter: BotWorkFilter,
): BotWorkItem[] {
  return items
    .filter((item) =>
      filter === 'all'
        ? true
        : filter === 'open'
          ? isBotWorkOpenStatus(item.status)
          : !isBotWorkOpenStatus(item.status),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export interface BotWorkDayGroup {
  /** `Today`, `Yesterday`, then `Thu, Dec 17`. */
  readonly label: string;
  readonly items: readonly BotWorkItem[];
}

/** Items grouped by the local day they last changed, newest first. */
export function groupBotWorkByDay(
  items: readonly BotWorkItem[],
  now: number,
  locale?: string,
): BotWorkDayGroup[] {
  const groups: { label: string; items: BotWorkItem[] }[] = [];
  for (const item of [...items].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  )) {
    const label = formatRunDay(Date.parse(item.updatedAt), now, locale);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/** A time as the panel shows it: `Today, 3:00 PM`, `Thu, Dec 17, 9:02 AM`. */
export function formatBotWorkTime(
  iso: string,
  now: number,
  locale?: string,
): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  return `${formatRunDay(at, now, locale)}, ${formatRunClock(at, locale)}`;
}

/** Updates the item view shows before "Show N earlier updates". */
export const BOT_WORK_VISIBLE_UPDATES = 5;

/** An item's updates newest first, split at what shows by default. */
export function botWorkProgress(updates: readonly BotWorkUpdate[]): {
  readonly shown: readonly BotWorkUpdate[];
  readonly earlier: readonly BotWorkUpdate[];
} {
  const newestFirst = [...updates].reverse();
  return {
    shown: newestFirst.slice(0, BOT_WORK_VISIBLE_UPDATES),
    earlier: newestFirst.slice(BOT_WORK_VISIBLE_UPDATES),
  };
}

/** Whether any item waits on the person (the header's dot). */
export function botWorkNeedsYou(items: readonly BotWorkItem[]): boolean {
  return items.some((item) => item.status === 'needs_you');
}

/** A `HH:MM` local time as a clock label: `9:00 AM`. */
export function formatBotClockTime(value: string, locale?: string): string {
  const [hours = '0', minutes = '0'] = value.split(':');
  const at = new Date(2026, 0, 5, Number(hours), Number(minutes)).getTime();
  return formatRunClock(at, locale);
}

const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [0, 6];

function sameDays(
  days: readonly number[],
  expected: readonly number[],
): boolean {
  return (
    days.length === expected.length &&
    expected.every((day) => days.includes(day))
  );
}

/** Days as words: `Weekdays`, `Weekends`, `Every day`, or `Mon, Wed, Fri`. */
export function formatBotActiveDays(
  days: readonly number[],
  locale?: string,
): string {
  if (days.length === 7) return 'Every day';
  if (sameDays(days, WEEKDAYS)) return 'Weekdays';
  if (sameDays(days, WEEKEND)) return 'Weekends';
  const short = new Intl.DateTimeFormat(locale, { weekday: 'short' });
  // Monday first; 2026-01-04 is a Sunday.
  return [...days]
    .sort((left, right) => ((left + 6) % 7) - ((right + 6) % 7))
    .map((day) => short.format(new Date(2026, 0, 4 + day)))
    .join(', ');
}

/**
 * When a Bot may check in, as a sentence: `Weekdays, 9:00 AM to 6:00 PM.`,
 * or `Any time.` with no active hours.
 */
export function formatBotActiveHours(
  hours: BotActiveHours | null,
  locale?: string,
): string {
  if (hours === null) return 'Any time.';
  return `${formatBotActiveDays(hours.days, locale)}, ${formatBotClockTime(
    hours.start,
    locale,
  )} to ${formatBotClockTime(hours.end, locale)}.`;
}
