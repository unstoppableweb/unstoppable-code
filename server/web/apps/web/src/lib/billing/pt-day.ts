// ---------------------------------------------------------------------------
// Pacific-Time calendar-day helpers (CAN-1028 / T11).
//
// The retired daily free-credit drip refilled once per PACIFIC calendar day, and
// the abuse admin reads still bucket drip history by that day, so "today" must
// be computed against `America/Los_Angeles` regardless of where the server
// runs. `apps/web` has no date library, so these helpers use
// native `Intl` with the standard IANA-offset trick: format an instant into its
// PT wall-clock parts, derive the PT→UTC offset from those parts, and snap to
// PT midnight. Recomputing the offset from the actual wall clock makes this
// DST-correct across both PST (UTC-8) and PDT (UTC-7).
//
// Every function takes an injectable `now` so tests are deterministic and never
// depend on the real clock.
// ---------------------------------------------------------------------------

const PT_TIME_ZONE = 'America/Los_Angeles';

interface PtWallClockParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
  second: number;
}

const PT_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: PT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function partValue(parts: Intl.DateTimeFormatPart[], type: string): number {
  const found = parts.find((p) => p.type === type);
  return found ? Number(found.value) : 0;
}

/** Break an instant into its Pacific-Time wall-clock calendar parts. */
function ptWallClockParts(now: Date): PtWallClockParts {
  const parts = PT_FORMATTER.formatToParts(now);
  // `hour12: false` can render midnight as "24" in some ICU builds; normalize.
  const rawHour = partValue(parts, 'hour');
  return {
    year: partValue(parts, 'year'),
    month: partValue(parts, 'month'),
    day: partValue(parts, 'day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: partValue(parts, 'minute'),
    second: partValue(parts, 'second'),
  };
}

/**
 * The PT→UTC offset (in ms) at `instant`, derived from the actual PT wall clock
 * so it is exact for both PST and PDT. `wallClockAsUtc − instant` isolates the
 * zone offset: the wall clock equals the true instant shifted by the zone
 * offset, so treating the wall-clock parts as if they were UTC and subtracting
 * the real instant yields that offset independent of the hour.
 */
function ptOffsetMs(instant: Date): number {
  const p = ptWallClockParts(instant);
  const wallClockAsUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  // The formatter has second precision; milliseconds are not part of the zone offset.
  return wallClockAsUtc - (instant.getTime() - instant.getUTCMilliseconds());
}

/**
 * The UTC instant of the most recent PT midnight at or before `now`.
 *
 * On a DST-transition day the offset at midnight differs from the offset at
 * `now` (e.g. midnight is PST but the afternoon is PDT), so a single-shot
 * `midnight − offsetAtNow` would land an hour off. We take that as a first guess
 * and then recompute the offset AT the guessed instant to correct it; midnight
 * is never inside the 2 AM DST gap, so one correction always converges.
 */
export function startOfPtDay(now: Date): Date {
  const p = ptWallClockParts(now);
  const wallMidnightAsUtc = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  const guess = new Date(wallMidnightAsUtc - ptOffsetMs(now));
  return new Date(wallMidnightAsUtc - ptOffsetMs(guess));
}
