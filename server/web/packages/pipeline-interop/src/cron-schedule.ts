// ---------------------------------------------------------------------------
// The desktop scheduler's five-field cron grammar and next-run lookup, moved
// here from `@canopy/desktop-shared/lib/automations` (which re-exports it) so
// the shared Bot install gate, which the web server also runs, refuses a
// schedule exactly when the desktop would (CAN-9523). See that module's header
// for the grammar and the DST behavior. Pure and dependency-free.
// ---------------------------------------------------------------------------

/**
 * Parsed representation of a single cron field — an explicit, sorted list of
 * matching integer values. The field-set retains every legal value in range,
 * even if the source expression used `*`, so matching can stay a simple
 * `Set.has`.
 */
export interface ParsedCronField {
  /** Sorted, deduplicated set of matching integers. */
  values: number[];
  /**
   * Whether the source field was `*` (wildcard) at the top level. POSIX cron
   * uses this to drive the day-of-month / day-of-week OR rule.
   */
  isWildcard: boolean;
}

/** Successfully parsed five-field cron expression. */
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

/**
 * Parse a five-field cron expression into a {@link ParsedCron} or a structured
 * `{ error }` payload. The error message is plain English so the renderer can
 * surface it inline without additional formatting.
 */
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

/** One field, with the field's name in its error. */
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

  // Day-of-week: normalize 7 → 0 (both represent Sunday). After this step
  // matching can treat the field as 0..6.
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

  // Split off the optional step ("/N").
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
    // Only a bare `*` (no step) is treated as a true wildcard. `*/N`
    // restricts the field — POSIX cron only triggers the day-of-month /
    // day-of-week OR rule for unrestricted fields.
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

// ---------------------------------------------------------------------------
// Next-run helpers
// ---------------------------------------------------------------------------

const MAX_LOOKAHEAD_YEARS = 5;
const MINUTE_MS = 60 * 1000;

/** How far, in minutes, a lookup checks for a run by default (five years). */
export const CRON_LOOKAHEAD_MINUTES = MAX_LOOKAHEAD_YEARS * 366 * 24 * 60;

/** The refusal for a cron with no run within {@link CRON_LOOKAHEAD_MINUTES}. */
export const CRON_NO_FUTURE_RUNS = 'Scheduled trigger has no future runs.';

/**
 * Compute the next moment after `after` that matches `expression`, or `null`
 * when no occurrence exists in the next {@link MAX_LOOKAHEAD_YEARS} years.
 *
 * The implementation steps minute-by-minute through local wall-clock time
 * (via `Date.getXxx()`), which naturally inherits Node's local-timezone DST
 * rules: spring-forward gaps cannot match because the underlying `Date`
 * never reports the missing wall-clock minute, while in a fall-back overlap
 * each pass is its own real-time minute and each can match. A local day
 * whose month, day of month and day of week can't match is skipped whole,
 * or in parts when the clock changes during it, so a schedule with no run
 * (such as `0 9 31 2 *`) costs about one check per day of the lookahead,
 * not one per minute, and no minute that could match is skipped.
 *
 * `withinMinutes` bounds the lookup, from the minute after `after`, for a
 * caller that scans in steps (a preview); the default is
 * {@link CRON_LOOKAHEAD_MINUTES}.
 */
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
  // Start at the next whole minute strictly after `after`, counted on the
  // clock's instants, not its local fields: in the hour a fall-back clock
  // change repeats, setting local seconds can land in the hour's first pass,
  // an hour before `after`. Each later candidate is a minute on, so every
  // instant after `after` is checked once, in order, and a local time the
  // change repeats matches on each pass.
  const candidate = new Date(
    Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS,
  );

  const limit = candidate.getTime() + withinMinutes * MINUTE_MS;

  while (candidate.getTime() <= limit) {
    if (!matchesCronDayAtLocalTime(parsed, candidate)) {
      // No minute of this local day matches: jump, passing only its minutes.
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

/**
 * How far, in minutes, a lookup can jump from `when` and pass only minutes of
 * its local day. At least 1, which passes none. To local midnight when the
 * UTC offset is the same there: clock changes are days apart, so none falls
 * on the way. Otherwise one does, and from then on the clock can show another
 * day, or this one again; halving the jump ends it before the change.
 */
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

/**
 * Whether two whole-minute instants have the same UTC offset. The seconds
 * count too: `getTimezoneOffset` drops those of an old local mean time.
 */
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

/** Whether the local day of `when` can match: month, day of month and week. */
function matchesCronDayAtLocalTime(parsed: ParsedCron, when: Date): boolean {
  // `getMonth` returns 0..11; cron month uses 1..12.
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
  // Day-of-week values are normalized to 0..6 during parsing, so `getDay()`
  // (which returns 0..6) lines up with `field.values` directly.
  return field.values.includes(value);
}

/**
 * Why a cron schedule can't be created, or null: the cron half of the
 * desktop's `validateAutomationTrigger`. A malformed expression, or one with
 * no run within {@link CRON_LOOKAHEAD_MINUTES} (such as `0 9 31 2 *`), is
 * refused.
 */
export function cronScheduleError(
  expression: string,
  now: Date = new Date(),
): string | null {
  const parsed = parseFiveFieldCron(expression);
  if ('error' in parsed) return parsed.error;
  if (getNextCronRun(expression, now) === null) return CRON_NO_FUTURE_RUNS;
  return null;
}
