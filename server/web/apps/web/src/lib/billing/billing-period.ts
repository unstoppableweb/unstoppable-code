// ---------------------------------------------------------------------------
// Billing period math for the subscription-renewal processor.
//
// All arithmetic is UTC calendar-month based. Period bounds are absolute
// instants persisted in `timestamptz` columns and stamped into Stripe PI
// metadata as epoch seconds; no user-facing surface renders a "billing day"
// from these fields, so Pacific-Time day semantics (`pt-day.ts`) — a
// drip-specific product rule — are deliberately NOT reused here. UTC month
// arithmetic also sidesteps DST entirely.
//
// Anchor-day preservation: a subscription billed on the 31st must renew on the
// 31st of every month that has one (clamping to Feb 28/29, Apr 30, ...), not
// drift to the 28th forever after the first February. The anchor day is stored
// in `BillingSubscription.metadata.renewalAnchorDay` at trial conversion;
// `readRenewalAnchorDay` narrows it back out of the Json column safely.
//
// The same Json column also carries `renewalPendingPeriodStart`, a SHORT-LIVED
// marker the renewal sweep writes before its Stripe call for rows that have no
// `currentPeriodEnd` to anchor on. Without it those rows re-derive their period
// start from `now` (or from a movable trial end) on every sweep, so a retry
// mints a Stripe idempotency key Stripe has never seen and can double-charge.
// `readRenewalPendingPeriodStart` narrows it back out; the sweep clears it on
// every terminal outcome. It is epoch SECONDS, matching the idempotency key's
// `Math.floor(start / 1000)` granularity and the PaymentIntent's
// `canopyPeriodStart` metadata, so a re-read anchor reproduces both
// byte-identically.
//
// Every function takes explicit inputs (no `new Date()` defaults) so tests are
// deterministic.
// ---------------------------------------------------------------------------

import type { BillingInterval } from '../../../generated/client';

export interface PeriodBounds {
  start: Date;
  end: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Number of days in the given UTC month (monthIndex is 0-based). */
function daysInUtcMonth(year: number, monthIndex: number): number {
  // Day 0 of the NEXT month is the last day of this month.
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/** The UTC day-of-month of `date` — the natural renewal anchor day. */
export function anchorDayOf(date: Date): number {
  return date.getUTCDate();
}

/**
 * Add `months` UTC calendar months to `date`, landing on `anchorDay` clamped
 * to the target month's length (Jan 31 + 1mo, anchor 31 → Feb 28; +2mo →
 * Mar 31). The time-of-day is preserved. Passing the anchor explicitly (rather
 * than deriving it from `date`) is what prevents permanent drift after a
 * clamped month.
 */
export function addMonthsClamped(
  date: Date,
  months: number,
  anchorDay: number,
): Date {
  const totalMonths = date.getUTCMonth() + months;
  const year = date.getUTCFullYear() + Math.floor(totalMonths / 12);
  const monthIndex = ((totalMonths % 12) + 12) % 12;
  const day = Math.min(anchorDay, daysInUtcMonth(year, monthIndex));
  return new Date(
    Date.UTC(
      year,
      monthIndex,
      day,
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

/**
 * The billing period beginning at `periodStart`: one anchor-preserving
 * calendar month for `MONTH`, twelve for `YEAR` (Feb 29 anchors clamp to
 * Feb 28 on non-leap years).
 */
export function nextPeriodBounds(input: {
  periodStart: Date;
  interval: BillingInterval;
  anchorDay: number;
}): PeriodBounds {
  const months = input.interval === 'YEAR' ? 12 : 1;
  return {
    start: input.periodStart,
    end: addMonthsClamped(input.periodStart, months, input.anchorDay),
  };
}

export interface PeriodBoundsCoveringResult {
  bounds: PeriodBounds;
  /** Whole intervals stepped over to reach a period that covers `now` (0 when healthy). */
  intervalsSkipped: number;
}

/**
 * Guards {@link periodBoundsCovering} against looping on a corrupt anchor
 * (e.g. an epoch-0 timestamp). 1200 months is a century of monthly periods —
 * unreachable for any real subscription, reachable in a few microseconds for a
 * garbage one.
 */
const MAX_PERIOD_ADVANCE_MONTHS = 1200;

/**
 * The first billing period on this anchor grid whose end is still ahead of
 * `now`.
 *
 * Identical to {@link nextPeriodBounds} for an on-time renewal, where the very
 * first period already covers `now` (`intervalsSkipped: 0`). For a LAPSED
 * anchor — a subscription whose stored period end is months in the past — it
 * steps forward whole intervals instead of returning a period that is itself
 * already over. The skipped periods are FORGIVEN, not collected: a lapsed row
 * is billed exactly once, for the period covering today, and jumps straight to
 * a future period end. Without this, a contiguous roll-forward back-bills one
 * elapsed period per sweep with no upper bound.
 *
 * Each candidate is recomputed from the ORIGINAL `periodStart` via
 * {@link addMonthsClamped} rather than by compounding the previous result, so a
 * 31st anchor that crosses February returns to the 31st instead of drifting
 * down to the 28th.
 *
 * PRECONDITION for the bracketing invariant: `periodStart <= now`. Given that,
 * the loop exits at the first step whose `end > now`, so the previous step had
 * `end <= now` and therefore `bounds.start <= now` — callers (usage-window
 * cycling, seat counting) may assume the returned period brackets `now`.
 *
 * With a FUTURE `periodStart` the loop body never runs and the returned period
 * is entirely in the future (`now < bounds.start < bounds.end`), exactly as
 * {@link nextPeriodBounds} would return. That is reachable — `processSubscription`'s
 * TRIALING branch has no `periodEnded` guard, and the removed ECW importer seeded
 * rows from a possibly-future `renewsAt` — so do NOT rely on bracketing without
 * establishing the precondition at the call site. The behaviour is deliberate:
 * clamping a future anchor to `now` here would silently re-anchor a not-yet-due
 * row off its grid.
 *
 * @throws {Error} when the anchor is so far in the past that the advance
 * exceeds {@link MAX_PERIOD_ADVANCE_MONTHS}; callers should park the row rather
 * than loop on corrupt data.
 */
export function periodBoundsCovering(input: {
  periodStart: Date;
  interval: BillingInterval;
  anchorDay: number;
  now: Date;
}): PeriodBoundsCoveringResult {
  const monthsPerInterval = input.interval === 'YEAR' ? 12 : 1;
  const nowMs = input.now.getTime();
  let intervalsSkipped = 0;
  let bounds = nextPeriodBounds({
    periodStart: input.periodStart,
    interval: input.interval,
    anchorDay: input.anchorDay,
  });
  while (bounds.end.getTime() <= nowMs) {
    intervalsSkipped += 1;
    const advanced = intervalsSkipped * monthsPerInterval;
    if (advanced > MAX_PERIOD_ADVANCE_MONTHS) {
      throw new Error(
        `periodBoundsCovering exceeded ${MAX_PERIOD_ADVANCE_MONTHS} months advancing ` +
          `from periodStart=${input.periodStart.toISOString()} ` +
          `(interval=${input.interval}, anchorDay=${input.anchorDay}) ` +
          `to cover now=${input.now.toISOString()}`,
      );
    }
    bounds = nextPeriodBounds({
      periodStart: addMonthsClamped(
        input.periodStart,
        advanced,
        input.anchorDay,
      ),
      interval: input.interval,
      anchorDay: input.anchorDay,
    });
  }
  return { bounds, intervalsSkipped };
}

/**
 * Whole billing intervals spanned between `from` and `to` on the UTC calendar
 * grid, floored, never negative. Used to size a gap that was already jumped
 * (e.g. reconciling a settled charge whose period start sits several intervals
 * past the row's last billed period end) rather than to walk one forward.
 *
 * Measured on `from`'s OWN anchor grid, so `to` does not have to sit on it.
 * A bare calendar-month diff would be wrong whenever the two anchors differ —
 * and they do on the activation path, where `to` comes from a `createdAt`
 * anchor while `from` is the row's billed period end. Without the day-of-month
 * correction below, `from = 2025-01-15, to = 2026-01-10` (YEAR) would report a
 * whole year elapsed for a span that is 5 days short of one, and
 * `from = 2026-05-31, to = 2026-07-01` would report 2 months for 31 days.
 *
 * The correction: a month only counts once `to` has reached that month's grid
 * day, clamped exactly the way {@link addMonthsClamped} clamps it (a 31 anchor
 * lands on Feb 28). Same-grid inputs land on the grid day precisely, so the
 * correction is a no-op there and the result stays exactly the `k` that
 * {@link periodBoundsCovering} skipped.
 *
 * A null `from` (a row that never had a billed period — a conversion) yields 0,
 * as does any `to` at or before `from`.
 */
export function intervalsBetween(
  from: Date | null,
  to: Date,
  interval: BillingInterval,
): number {
  if (from === null || to.getTime() <= from.getTime()) {
    return 0;
  }
  let months =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 +
    (to.getUTCMonth() - from.getUTCMonth());
  // `to` has not yet reached the grid day in its own month, so that month's
  // interval has not fully elapsed.
  const gridDay = Math.min(
    from.getUTCDate(),
    daysInUtcMonth(to.getUTCFullYear(), to.getUTCMonth()),
  );
  if (to.getUTCDate() < gridDay) {
    months -= 1;
  }
  const monthsPerInterval = interval === 'YEAR' ? 12 : 1;
  return Math.max(0, Math.floor(months / monthsPerInterval));
}

/**
 * Whether subscription metadata carries a valid persisted `renewalAnchorDay`
 * marker. Used both to read the anchor and to decide whether an advance
 * should persist one (rows that gained period bounds without a conversion —
 * e.g. admin-created — lack the marker, and deriving the anchor from a
 * clamped `currentPeriodStart` forever would drift it downward after every
 * short month).
 */
export function hasRenewalAnchorDay(
  metadata: unknown,
): metadata is { renewalAnchorDay: number } {
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !('renewalAnchorDay' in metadata)
  ) {
    return false;
  }
  const value: unknown = Reflect.get(metadata, 'renewalAnchorDay');
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 31
  );
}

/**
 * Narrow `BillingSubscription.metadata` (a Json column, typed `unknown` at
 * this boundary) back into the persisted `renewalAnchorDay`, falling back to
 * the UTC day-of-month of `fallback` (typically `currentPeriodStart`) when the
 * marker is absent or malformed.
 */
export function readRenewalAnchorDay(
  metadata: unknown,
  fallback: Date,
): number {
  if (hasRenewalAnchorDay(metadata)) {
    return metadata.renewalAnchorDay;
  }
  return fallback.getUTCDate();
}

/**
 * The widest epoch-seconds marker value treated as plausible: 2100-01-01 UTC.
 *
 * Bounds a CORRUPT marker (most plausibly a millisecond value written where
 * seconds were expected — `Date.now()` is ~1.8e12, three orders of magnitude
 * past any real epoch-seconds timestamp). Such a value trivially satisfies the
 * `bounds.end > now` staleness guard in `pendingChargePlan`, so without a
 * ceiling the row would be billed for and advanced into a period tens of
 * thousands of years out, leaving it silently un-renewable forever. Rejecting
 * here makes the marker fail CLOSED: the reader returns null and the sweep
 * re-mints a fresh anchor.
 */
const MAX_PLAUSIBLE_EPOCH_SECONDS = 4_102_444_800;

/**
 * Whether two instants fall in the same whole epoch second.
 *
 * The comparison every ledger/grid match must use. Timestamps that round-trip
 * through Stripe metadata are truncated to epoch seconds (`Math.floor(ms /
 * 1000)` out, `seconds * 1000` back) and so always carry `ms = 0`, while
 * timestamps derived from `new Date()` or a DB column almost never do —
 * `addMonthsClamped` deliberately preserves `getUTCMilliseconds()`. Comparing
 * those two families with `getTime()` silently never matches.
 */
export function sameEpochSecond(a: Date, b: Date): boolean {
  return Math.floor(a.getTime() / 1000) === Math.floor(b.getTime() / 1000);
}

/**
 * Whether subscription metadata carries a valid persisted
 * `renewalPendingPeriodStart` marker: the period start the renewal sweep
 * committed to BEFORE calling Stripe, as a positive integer epoch **seconds**.
 *
 * Only rows with no `currentPeriodEnd` ever carry it — rows that do have one
 * are already anchored on a durable grid. It is deliberately transient: every
 * terminal outcome (advance, cancel, decline) deletes it, so a stale marker can
 * only survive a `deferUnprocessable` park, which is exactly the case that must
 * replay the same key.
 *
 * Bounded above by {@link MAX_PLAUSIBLE_EPOCH_SECONDS} so a millis-as-seconds
 * corruption fails closed instead of parking the row past the heat death of the
 * billing grid.
 */
export function hasRenewalPendingPeriodStart(
  metadata: unknown,
): metadata is { renewalPendingPeriodStart: number } {
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata) ||
    !('renewalPendingPeriodStart' in metadata)
  ) {
    return false;
  }
  const value: unknown = Reflect.get(metadata, 'renewalPendingPeriodStart');
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_PLAUSIBLE_EPOCH_SECONDS
  );
}

/**
 * Whether the marker KEY is present at all, valid or not.
 *
 * Deliberately distinct from {@link hasRenewalPendingPeriodStart}, which also
 * validates the value. Clearing must key off mere presence: gating the delete on
 * validity would let a corrupt marker (out of range, non-integer, a string)
 * survive every advance, cancel, and decline forever, quietly falsifying the
 * "every terminal outcome clears it" invariant the renewal sweep documents.
 */
export function hasRenewalPendingPeriodStartKey(metadata: unknown): boolean {
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    'renewalPendingPeriodStart' in metadata
  );
}

/**
 * Narrow `BillingSubscription.metadata` (a Json column, typed `unknown` at this
 * boundary) back into the persisted pending period start, or null when the
 * marker is absent or malformed.
 *
 * Stored as epoch seconds, so the returned `Date` lands on an exact second and
 * `Math.floor(date.getTime() / 1000)` round-trips it losslessly — which is what
 * makes the idempotency key byte-identical across retries.
 */
export function readRenewalPendingPeriodStart(metadata: unknown): Date | null {
  if (!hasRenewalPendingPeriodStart(metadata)) {
    return null;
  }
  return new Date(metadata.renewalPendingPeriodStart * 1000);
}

/**
 * The next payday-aligned dunning retry instant: the first upcoming 1st or
 * 15th of a month (00:00 UTC) that is at least `minGapDays` after `now`.
 * Payday alignment (retrying when accounts are most likely funded) measurably
 * improves recovery; the minimum gap prevents a failure on e.g. the 14th from
 * burning a retry attempt the very next morning.
 */
export function nextPaydayRetryAt(now: Date, minGapDays: number): Date {
  const threshold = now.getTime() + minGapDays * DAY_MS;
  const year = now.getUTCFullYear();
  const monthIndex = now.getUTCMonth();
  // Candidate paydays across this month and the next two cover every possible
  // threshold within a minGapDays of up to ~45 days.
  for (let offset = 0; offset <= 2; offset += 1) {
    for (const day of [1, 15]) {
      const candidate = new Date(Date.UTC(year, monthIndex + offset, day));
      if (candidate.getTime() >= threshold) {
        return candidate;
      }
    }
  }
  // Unreachable for minGapDays <= 45; kept as a defensive fallback.
  return new Date(Date.UTC(year, monthIndex + 3, 1));
}
