import { groupContiguousRuns } from './group-runs';
import { formatRelativeTime } from './format-relative-time';

export interface ArchivedChatListEntry {
  readonly id: string;
  readonly title: string;
  readonly archivedAt: string;
  readonly createdAt: string;
  readonly turnCount: number;
  readonly unread?: boolean;
  readonly restorable: boolean;
}

export type ArchivedChatSort = 'archived' | 'started' | 'turns' | 'name';

export type ArchivedChatFilter = 'all' | 'unread' | 'restorable';

export const ARCHIVED_CHAT_SORT_OPTIONS: readonly {
  readonly value: ArchivedChatSort;
  readonly label: string;
}[] = [
  { value: 'archived', label: 'Recently archived' },
  { value: 'started', label: 'Recently started' },
  { value: 'turns', label: 'Most turns' },
  { value: 'name', label: 'Name' },
];

export const DEFAULT_ARCHIVED_CHAT_SORT: ArchivedChatSort = 'archived';

export function isArchivedChatSort(value: unknown): value is ArchivedChatSort {
  return ARCHIVED_CHAT_SORT_OPTIONS.some((option) => option.value === value);
}

function parseTime(iso: string): number | null {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? time : null;
}

export function filterArchivedChats<T extends ArchivedChatListEntry>(
  items: readonly T[],
  {
    query,
    filter,
  }: { readonly query: string; readonly filter: ArchivedChatFilter },
): T[] {
  const needle = query.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (filter === 'unread' && item.unread !== true) return false;
    if (filter === 'restorable' && !item.restorable) return false;
    return needle === '' || item.title.toLocaleLowerCase().includes(needle);
  });
}

function compareTimesDesc(a: string, b: string): number {
  const left = parseTime(a);
  const right = parseTime(b);
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}

const nameCollator = new Intl.Collator(undefined, {
  sensitivity: 'base',
  numeric: true,
});

function compareByKey(
  a: ArchivedChatListEntry,
  b: ArchivedChatListEntry,
  sort: ArchivedChatSort,
): number {
  switch (sort) {
    case 'archived':
      return compareTimesDesc(a.archivedAt, b.archivedAt);
    case 'started':
      return compareTimesDesc(a.createdAt, b.createdAt);
    case 'turns':
      return b.turnCount - a.turnCount;
    case 'name':
      return nameCollator.compare(a.title, b.title);
  }
}

export function sortArchivedChats<T extends ArchivedChatListEntry>(
  items: readonly T[],
  sort: ArchivedChatSort,
): T[] {
  return [...items].sort((a, b) => {
    const byKey = compareByKey(a, b, sort);
    if (byKey !== 0) return byKey;
    const byArchived = compareTimesDesc(a.archivedAt, b.archivedAt);
    if (byArchived !== 0) return byArchived;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

export interface ArchivedChatCounts {
  readonly all: number;
  readonly unread: number;
  readonly restorable: number;
}

export function countArchivedChats(
  items: readonly ArchivedChatListEntry[],
): ArchivedChatCounts {
  let unread = 0;
  let restorable = 0;
  for (const item of items) {
    if (item.unread === true) unread += 1;
    if (item.restorable) restorable += 1;
  }
  return { all: items.length, unread, restorable };
}

const monthFormatter = new Intl.DateTimeFormat(undefined, { month: 'long' });
const monthYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'long',
  year: 'numeric',
});
const weekdayTimeFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
});
const monthDayFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});
const monthDayYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const clockFormatter = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

function startOfLocalDay(time: number): Date {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function calendarDaysBetween(then: number, now: number): number {
  const a = new Date(then);
  const b = new Date(now);
  const dayA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const dayB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((dayB - dayA) / 86_400_000);
}

export interface ArchivedChatGroup<T> {
  readonly key: string;
  readonly label: string | null;
  readonly items: readonly T[];
}

function dateBucket(
  time: number | null,
  now: number,
): { key: string; label: string } {
  if (time === null) return { key: 'older', label: 'Older' };
  const today = startOfLocalDay(now);
  if (time >= today.getTime()) return { key: 'today', label: 'Today' };
  const yesterday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 1,
  );
  if (time >= yesterday.getTime()) {
    return { key: 'yesterday', label: 'Yesterday' };
  }
  const sinceMonday = (today.getDay() + 6) % 7;
  const weekStart = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - sinceMonday,
  );
  if (time >= weekStart.getTime()) {
    return { key: 'week', label: 'Earlier this week' };
  }
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  if (time >= monthStart.getTime()) {
    return { key: 'month', label: 'Earlier this month' };
  }
  const date = new Date(time);
  const sameYear = date.getFullYear() === today.getFullYear();
  return {
    key: `month-${String(date.getFullYear())}-${String(date.getMonth())}`,
    label: sameYear
      ? monthFormatter.format(date)
      : monthYearFormatter.format(date),
  };
}

export function groupArchivedChats<T extends ArchivedChatListEntry>(
  items: readonly T[],
  sort: ArchivedChatSort,
  now: number,
): ArchivedChatGroup<T>[] {
  if (items.length === 0) return [];
  if (sort !== 'archived' && sort !== 'started') {
    return [{ key: 'all', label: null, items }];
  }
  const labels = new Map<string, string>();
  const runs = groupContiguousRuns(items, (item) => {
    const bucket = dateBucket(
      parseTime(sort === 'archived' ? item.archivedAt : item.createdAt),
      now,
    );
    labels.set(bucket.key, bucket.label);
    return bucket.key;
  });
  return runs.map((run) => ({
    key:
      run.occurrence === 0 ? run.key : `${run.key}-${String(run.occurrence)}`,
    label: labels.get(run.key) ?? null,
    items: run.rows,
  }));
}

export function formatArchivedChatTime(iso: string, now: number): string {
  const time = parseTime(iso);
  if (time === null) return '';
  if (now - time < 60_000) return 'just now';
  const days = calendarDaysBetween(time, now);
  if (days === 0) return formatRelativeTime(time, now);
  if (days <= 6) return weekdayTimeFormatter.format(time);
  return new Date(time).getFullYear() === new Date(now).getFullYear()
    ? monthDayFormatter.format(time)
    : monthDayYearFormatter.format(time);
}

function fullDateTime(iso: string): string | null {
  const time = parseTime(iso);
  if (time === null) return null;
  return `${monthDayYearFormatter.format(time)} at ${clockFormatter.format(time)}`;
}

export function archivedChatTimeTooltip(
  item: Pick<ArchivedChatListEntry, 'archivedAt' | 'createdAt'>,
): string {
  const archived = fullDateTime(item.archivedAt);
  const started = fullDateTime(item.createdAt);
  return [
    archived === null ? null : `Archived ${archived}`,
    started === null ? null : `Started ${started}`,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
}
