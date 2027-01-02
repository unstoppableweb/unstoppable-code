import {
  isBotWorkOpenStatus,
  type BotActiveHours,
  type BotWorkDecisionWaits,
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
  needs_you: 'queued',
  paused: 'paused',
  done: 'done',
  failed: 'failed',
  stopped: 'cancelled',
};

const WORDS: Readonly<Record<BotWorkStatus, string>> = {
  active: 'Running',
  needs_you: 'Waiting',
  paused: 'Paused',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

export function botWorkStatusView(status: BotWorkStatus): {
  readonly word: string;
  readonly glyph: StatusGlyphState;
} {
  return { word: WORDS[status], glyph: GLYPHS[status] };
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

export interface BotWorkGroup {
  readonly key: 'open' | 'done';
  readonly items: readonly BotWorkItem[];
}

export function groupBotWork(
  items: readonly BotWorkItem[],
  filter: BotWorkFilter,
): BotWorkGroup[] {
  const keys = ['open', 'done'] as const;
  return keys.flatMap((key) => {
    if (filter !== 'all' && filter !== key) return [];
    const grouped = filterBotWork(items, key);
    return grouped.length === 0 ? [] : [{ key, items: grouped }];
  });
}

export function formatBotWorkDay(
  iso: string,
  now: number,
  locale?: string,
): string {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? formatRunDay(at, now, locale) : '';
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

export function botWorkHistory(item: BotWorkItem): BotWorkUpdate[] {
  return item.updates
    .filter(
      (update, index, updates) =>
        index !== updates.length - 1 ||
        update.detail !== null ||
        (update.title !== item.summary && update.title !== item.title),
    )
    .reverse();
}

export function botWorkWaitsForDecision(
  item: BotWorkItem,
  waits: BotWorkDecisionWaits | undefined,
): boolean {
  return (
    isBotWorkOpenStatus(item.status) &&
    waits?.waitingItemIds.includes(item.itemId) === true
  );
}

export function botWorkListedFirst(
  item: BotWorkItem,
  waits: BotWorkDecisionWaits | undefined,
): boolean {
  return waits === undefined
    ? item.status === 'needs_you'
    : isBotWorkOpenStatus(item.status) &&
        waits.attentionItemIds.includes(item.itemId);
}

export function botWorkNeedsYou(
  items: readonly BotWorkItem[],
  waits: BotWorkDecisionWaits | undefined,
): boolean {
  return items.some((item) => botWorkListedFirst(item, waits));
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
