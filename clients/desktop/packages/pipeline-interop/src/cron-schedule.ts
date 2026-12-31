export interface ParsedCronField {
  values: number[];
  isWildcard: boolean;
}

export interface ParsedCron {
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

interface FieldSpec {
  name: 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek';
  min: number;
  max: number;
}

const MINUTE_SPEC: FieldSpec = { name: 'minute', min: 0, max: 59 };
const HOUR_SPEC: FieldSpec = { name: 'hour', min: 0, max: 23 };
const DAY_OF_MONTH_SPEC: FieldSpec = { name: 'dayOfMonth', min: 1, max: 31 };
const MONTH_SPEC: FieldSpec = { name: 'month', min: 1, max: 12 };
const DAY_OF_WEEK_SPEC: FieldSpec = { name: 'dayOfWeek', min: 0, max: 7 };

export function parseFiveFieldCron(
  expression: string,
): ParsedCron | { error: string } {
  if (typeof expression !== 'string') {
    return { error: 'Cron expression must be a string.' };
  }
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return { error: 'Cron expression must not be empty.' };
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return {
      error: `Cron expression must have exactly 5 fields (got ${fields.length}).`,
    };
  }

  const [
    minuteSource,
    hourSource,
    dayOfMonthSource,
    monthSource,
    dayOfWeekSource,
  ] = fields;
  const minute = parseNamedCronField(minuteSource, MINUTE_SPEC);
  if ('error' in minute) return minute;
  const hour = parseNamedCronField(hourSource, HOUR_SPEC);
  if ('error' in hour) return hour;
  const dayOfMonth = parseNamedCronField(dayOfMonthSource, DAY_OF_MONTH_SPEC);
  if ('error' in dayOfMonth) return dayOfMonth;
  const month = parseNamedCronField(monthSource, MONTH_SPEC);
  if ('error' in month) return month;
  const dayOfWeek = parseNamedCronField(dayOfWeekSource, DAY_OF_WEEK_SPEC);
  if ('error' in dayOfWeek) return dayOfWeek;
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

function parseNamedCronField(
  fieldSource: string,
  spec: FieldSpec,
): ParsedCronField | { error: string } {
  const field = parseCronField(fieldSource, spec);
  if ('error' in field) {
    return {
      error: `Invalid ${humanFieldName(spec.name)} field "${fieldSource}": ${field.error}`,
    };
  }
  return field.field;
}

function parseCronField(
  fieldSource: string,
  spec: FieldSpec,
): { field: ParsedCronField } | { error: string } {
  if (fieldSource.length === 0) {
    return { error: 'field is empty.' };
  }
  const segments = fieldSource.split(',');
  const valueSet = new Set<number>();
  let isWildcard = false;

  for (const segment of segments) {
    const result = parseCronSegment(segment, spec);
    if ('error' in result) {
      return { error: result.error };
    }
    if (result.isWildcard && segments.length === 1) {
      isWildcard = true;
    }
    for (const value of result.values) {
      valueSet.add(value);
    }
  }

  if (spec.name === 'dayOfWeek' && valueSet.has(7)) {
    valueSet.delete(7);
    valueSet.add(0);
  }

  if (valueSet.size === 0) {
    return { error: 'field matches no values.' };
  }

  const values = Array.from(valueSet).sort((a, b) => a - b);
  return { field: { values, isWildcard } };
}

interface CronSegmentResult {
  values: number[];
  isWildcard: boolean;
}

function parseCronSegment(
  segment: string,
  spec: FieldSpec,
): CronSegmentResult | { error: string } {
  if (segment.length === 0) {
    return { error: 'empty segment.' };
  }

  let body = segment;
  let step = 1;
  const slashIndex = segment.indexOf('/');
  if (slashIndex !== -1) {
    body = segment.slice(0, slashIndex);
    const stepText = segment.slice(slashIndex + 1);
    if (body !== '*' && !body.includes('-')) {
      return {
        error: 'step syntax is only supported for wildcard or range segments.',
      };
    }
    if (!/^[0-9]+$/.test(stepText)) {
      return { error: `step "${stepText}" must be a positive integer.` };
    }
    const parsedStep = Number.parseInt(stepText, 10);
    if (!Number.isInteger(parsedStep) || parsedStep <= 0) {
      return { error: `step "${stepText}" must be a positive integer.` };
    }
    step = parsedStep;
  }

  let rangeStart: number;
  let rangeEnd: number;
  let isWildcard = false;

  if (body === '*') {
    rangeStart = spec.min;
    rangeEnd = spec.max;
    isWildcard = step === 1;
  } else if (body.includes('-')) {
    const dashIndex = body.indexOf('-');
    const startText = body.slice(0, dashIndex);
    const endText = body.slice(dashIndex + 1);
    if (!/^[0-9]+$/.test(startText) || !/^[0-9]+$/.test(endText)) {
      return { error: `range "${body}" must use numeric bounds.` };
    }
    rangeStart = Number.parseInt(startText, 10);
    rangeEnd = Number.parseInt(endText, 10);
    if (rangeStart > rangeEnd) {
      return {
        error: `range "${body}" must have start ≤ end.`,
      };
    }
  } else {
    if (!/^[0-9]+$/.test(body)) {
      return { error: `value "${body}" must be numeric.` };
    }
    rangeStart = Number.parseInt(body, 10);
    rangeEnd = rangeStart;
  }

  if (rangeStart < spec.min || rangeEnd > spec.max) {
    return {
      error: `values must fall within ${spec.min}..${spec.max} (got ${rangeStart}..${rangeEnd}).`,
    };
  }

  const values: number[] = [];
  for (let value = rangeStart; value <= rangeEnd; value += step) {
    values.push(value);
  }
  return { values, isWildcard };
}

function humanFieldName(name: FieldSpec['name']): string {
  switch (name) {
    case 'minute':
      return 'minute';
    case 'hour':
      return 'hour';
    case 'dayOfMonth':
      return 'day-of-month';
    case 'month':
      return 'month';
    case 'dayOfWeek':
      return 'day-of-week';
  }
}

const MAX_LOOKAHEAD_YEARS = 5;
const MINUTE_MS = 60 * 1000;

export const CRON_LOOKAHEAD_MINUTES = MAX_LOOKAHEAD_YEARS * 366 * 24 * 60;

export const CRON_NO_FUTURE_RUNS = 'Scheduled trigger has no future runs.';

export function getNextCronRun(
  expression: string,
  after: Date,
  withinMinutes: number = CRON_LOOKAHEAD_MINUTES,
): Date | null {
  const parsed = parseFiveFieldCron(expression);
  if ('error' in parsed) {
    return null;
  }
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) {
    return null;
  }
  return advanceToNextCronMatch(parsed, after, withinMinutes);
}

function advanceToNextCronMatch(
  parsed: ParsedCron,
  after: Date,
  withinMinutes: number,
): Date | null {
  const candidate = new Date(
    Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS,
  );

  const limit = candidate.getTime() + withinMinutes * MINUTE_MS;

  while (candidate.getTime() <= limit) {
    if (!matchesCronDayAtLocalTime(parsed, candidate)) {
      candidate.setTime(
        candidate.getTime() + minutesLeftInLocalDay(candidate) * MINUTE_MS,
      );
      continue;
    }
    if (matchesCronTimeAtLocalTime(parsed, candidate)) {
      return new Date(candidate.getTime());
    }
    candidate.setTime(candidate.getTime() + MINUTE_MS);
  }

  return null;
}

function minutesLeftInLocalDay(when: Date): number {
  let minutes = 24 * 60 - when.getHours() * 60 - when.getMinutes();
  while (
    minutes > 1 &&
    !hasSameUtcOffset(when, new Date(when.getTime() + minutes * MINUTE_MS))
  ) {
    minutes = Math.floor(minutes / 2);
  }
  return minutes;
}

function hasSameUtcOffset(a: Date, b: Date): boolean {
  return (
    a.getTimezoneOffset() === b.getTimezoneOffset() &&
    a.getSeconds() === b.getSeconds()
  );
}

function matchesCronTimeAtLocalTime(parsed: ParsedCron, when: Date): boolean {
  return (
    fieldMatches(parsed.minute, when.getMinutes()) &&
    fieldMatches(parsed.hour, when.getHours())
  );
}

function matchesCronDayAtLocalTime(parsed: ParsedCron, when: Date): boolean {
  const dayOfMonth = when.getDate();
  const month = when.getMonth() + 1;
  const dayOfWeek = when.getDay();

  if (!fieldMatches(parsed.month, month)) return false;

  const domRestricted = !parsed.dayOfMonth.isWildcard;
  const dowRestricted = !parsed.dayOfWeek.isWildcard;
  const domMatch = fieldMatches(parsed.dayOfMonth, dayOfMonth);
  const dowMatch = fieldMatches(parsed.dayOfWeek, dayOfWeek);

  if (domRestricted && dowRestricted) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

function fieldMatches(field: ParsedCronField, value: number): boolean {
  return field.values.includes(value);
}

export function cronScheduleError(
  expression: string,
  now: Date = new Date(),
): string | null {
  const parsed = parseFiveFieldCron(expression);
  if ('error' in parsed) return parsed.error;
  if (getNextCronRun(expression, now) === null) return CRON_NO_FUTURE_RUNS;
  return null;
}

export type AutomationTriggerTiming =
  | { readonly kind: 'cron'; readonly expression: string }
  | { readonly kind: 'one_time'; readonly runAt: string };

export function getNextAutomationTriggerRun(
  trigger: AutomationTriggerTiming,
  after: Date,
): Date | null {
  if (trigger.kind === 'cron') {
    return getNextCronRun(trigger.expression, after);
  }
  if (trigger.kind === 'one_time') {
    const runAt = new Date(trigger.runAt);
    if (Number.isNaN(runAt.getTime())) {
      return null;
    }
    if (runAt.getTime() <= after.getTime()) {
      return null;
    }
    return runAt;
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateAutomationTrigger(trigger: unknown): string | null {
  if (!isPlainObject(trigger)) {
    return 'Trigger must be an object.';
  }
  if (trigger.timezone !== 'local') {
    return 'Trigger timezone must be "local".';
  }
  if (trigger.kind === 'cron') {
    if (typeof trigger.expression !== 'string') {
      return 'Scheduled trigger expression must be a string.';
    }
    return cronScheduleError(trigger.expression);
  }
  if (trigger.kind === 'one_time') {
    if (typeof trigger.runAt !== 'string' || trigger.runAt.trim() === '') {
      return 'One-time trigger runAt must be a non-empty ISO string.';
    }
    const runAt = new Date(trigger.runAt);
    if (Number.isNaN(runAt.getTime())) {
      return 'One-time trigger runAt must be a valid ISO date string.';
    }
    return null;
  }
  return `Unknown trigger kind: ${String(trigger.kind)}`;
}
