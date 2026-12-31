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

export function botWorkStatusView(status: BotWorkStatus): {
  readonly word: string;
  readonly glyph: StatusGlyphState;
} {
  return { word: BOT_WORK_STATUS_WORDS[status], glyph: GLYPHS[status] };
}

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
  readonly label: string;
  readonly items: readonly BotWorkItem[];
}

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

export function formatBotWorkTime(
  iso: string,
  now: number,
  locale?: string,
): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  return `${formatRunDay(at, now, locale)}, ${formatRunClock(at, locale)}`;
}

export const BOT_WORK_VISIBLE_UPDATES = 5;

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

export function botWorkNeedsYou(items: readonly BotWorkItem[]): boolean {
  return items.some((item) => item.status === 'needs_you');
}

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

export function formatBotActiveDays(
  days: readonly number[],
  locale?: string,
): string {
  if (days.length === 7) return 'Every day';
  if (sameDays(days, WEEKDAYS)) return 'Weekdays';
  if (sameDays(days, WEEKEND)) return 'Weekends';
  const short = new Intl.DateTimeFormat(locale, { weekday: 'short' });
  return [...days]
    .sort((left, right) => ((left + 6) % 7) - ((right + 6) % 7))
    .map((day) => short.format(new Date(2026, 0, 4 + day)))
    .join(', ');
}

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
