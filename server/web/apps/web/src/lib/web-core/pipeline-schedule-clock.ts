import type { PipelineScheduleTrigger } from '@canopy/protocol/canopy-core';

export interface PipelineScheduleSlot {
  readonly key: string;
  readonly at: Date;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const LOOKAHEAD_DAYS = 5 * 366;

interface CronField {
  readonly values: readonly number[];
  readonly restricted: boolean;
}

interface ParsedCron {
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

const FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
] as const;

function parseField(
  source: string,
  spec: { readonly min: number; readonly max: number },
  dayOfWeek: boolean,
): CronField | null {
  const values = new Set<number>();
  const segments = source.split(',');
  let wildcard = false;
  for (const segment of segments) {
    const [body = '', stepText] = segment.split('/');
    const step = stepText === undefined ? 1 : Number.parseInt(stepText, 10);
    if (!Number.isInteger(step) || step <= 0) return null;
    let start: number;
    let end: number;
    if (body === '*') {
      start = spec.min;
      end = spec.max;
      if (step === 1 && segments.length === 1) wildcard = true;
    } else if (body.includes('-')) {
      const [from = '', to = ''] = body.split('-');
      start = Number.parseInt(from, 10);
      end = Number.parseInt(to, 10);
    } else {
      start = Number.parseInt(body, 10);
      end = start;
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < spec.min ||
      end > spec.max ||
      start > end
    )
      return null;
    for (let value = start; value <= end; value += step)
      values.add(dayOfWeek && value === 7 ? 0 : value);
  }
  if (values.size === 0) return null;
  return {
    values: [...values].sort((left, right) => left - right),
    restricted: !wildcard,
  };
}

function parseCron(expression: string): ParsedCron | null {
  const sources = expression.trim().split(/\s+/);
  if (sources.length !== 5) return null;
  const fields = sources.map((source, index) => {
    const spec = FIELDS[index];
    return spec === undefined ? null : parseField(source, spec, index === 4);
  });
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null;
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function wallClockAt(instantMs: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(instantMs))
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return Date.UTC(
    parts.year ?? 1970,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
  );
}

function instantsOf(wallMs: number, timeZone: string): number[] {
  const offsets = new Set<number>();
  for (const probe of [wallMs - DAY_MS, wallMs, wallMs + DAY_MS]) {
    const instant = Math.floor(probe / MINUTE_MS) * MINUTE_MS;
    offsets.add(wallClockAt(instant, timeZone) - instant);
  }
  const instants = new Set<number>();
  for (const offset of offsets) {
    const instant = wallMs - offset;
    if (wallClockAt(instant, timeZone) === wallMs) instants.add(instant);
  }
  return [...instants].sort((left, right) => left - right);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

function cronSlotKey(timeZone: string, wallMs: number): string {
  const wall = new Date(wallMs);
  return `cron:${timeZone}:${pad(wall.getUTCFullYear(), 4)}-${pad(
    wall.getUTCMonth() + 1,
  )}-${pad(wall.getUTCDate())}T${pad(wall.getUTCHours())}:${pad(
    wall.getUTCMinutes(),
  )}`;
}

function dayMatches(cron: ParsedCron, day: Date): boolean {
  if (!cron.month.values.includes(day.getUTCMonth() + 1)) return false;
  const dayOfMonth = cron.dayOfMonth.values.includes(day.getUTCDate());
  const dayOfWeek = cron.dayOfWeek.values.includes(day.getUTCDay());
  return cron.dayOfMonth.restricted && cron.dayOfWeek.restricted
    ? dayOfMonth || dayOfWeek
    : dayOfMonth && dayOfWeek;
}

export function nextCronSlot(
  expression: string,
  timeZone: string,
  after: Date,
): PipelineScheduleSlot | null {
  const cron = parseCron(expression);
  if (cron === null || Number.isNaN(after.getTime())) return null;
  const afterMs = after.getTime();
  const afterWall = wallClockAt(afterMs, timeZone);
  const firstDay = Math.floor(afterWall / DAY_MS) * DAY_MS;
  for (let index = 0; index <= LOOKAHEAD_DAYS; index += 1) {
    const dayMs = firstDay + index * DAY_MS;
    if (!dayMatches(cron, new Date(dayMs))) continue;
    for (const hour of cron.hour.values)
      for (const minute of cron.minute.values) {
        const wallMs = dayMs + hour * 60 * MINUTE_MS + minute * MINUTE_MS;
        if (wallMs < afterWall) continue;
        const first = instantsOf(wallMs, timeZone)[0];
        if (first === undefined || first <= afterMs) continue;
        return { key: cronSlotKey(timeZone, wallMs), at: new Date(first) };
      }
  }
  return null;
}

export function oneTimeSlot(runAt: Date): PipelineScheduleSlot {
  return { key: `once:${runAt.toISOString()}`, at: runAt };
}

export function nextScheduleSlot(
  trigger: PipelineScheduleTrigger,
  after: Date,
): PipelineScheduleSlot | null {
  if (trigger.kind === 'cron')
    return nextCronSlot(trigger.expression, trigger.timeZone, after);
  const slot = oneTimeSlot(new Date(trigger.runAt));
  return slot.at.getTime() > after.getTime() ? slot : null;
}
