import {
  UsageAnalyticsOptOutPingSchema,
  type UsageAnalyticsOptOutPing,
} from '@canopy/protocol/usage-analytics-optout';
import type { UsageDataPolicy } from '../lib/usage-data-policy';

export type OptOutReason = UsageAnalyticsOptOutPing['reason'];
export type OptOutChannel = UsageAnalyticsOptOutPing['channel'];

export type OptOutUnknownCause =
  | 'preferences-unreadable'
  | 'context-unknown'
  | 'org-policy-unreadable'
  | 'denial-journal-unreadable'
  | 'preferences-unconfirmed'
  | 'attribution-unknown';

export type OptOutSuppressedCause =
  | 'consent-pending'
  | 'declined-at-onboarding';

export type OptOutState =
  | { kind: 'on' }
  | { kind: 'off'; reason: OptOutReason }
  | { kind: 'suppressed'; cause: OptOutSuppressedCause }
  | { kind: 'unknown'; cause: OptOutUnknownCause };

export type MarkerRead =
  | { kind: 'missing' }
  | { kind: 'present'; utcDate: string }
  | { kind: 'unreadable'; lastWrittenUtcDate: string | null };

export interface OptOutMarkerStore {
  read(): Promise<MarkerRead>;
  write(utcDate: string): Promise<void>;
}

export type OptOutFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: { 'Content-Type': 'application/json' };
    body: string;
    credentials: 'omit';
    redirect: 'error';
    signal: AbortSignal;
  },
) => Promise<{ status: number }>;

export interface UsageAnalyticsOptOutPingOptions {
  channel: OptOutChannel | null;
  isPackaged: boolean;
  allowsAutomaticCall: boolean;
  policy: Pick<
    UsageDataPolicy,
    | 'getUsageDataPolicySnapshot'
    | 'hasWorkspaceContext'
    | 'isOrganizationPolicyUnreadable'
    | 'isConsentPending'
    | 'wasAnalyticsDeclinedAtOnboarding'
    | 'subscribe'
    | 'whenSettled'
  >;
  readStoredProductAnalytics: () => Promise<
    'allowed' | 'denied' | 'unconfirmed' | 'denial-journal-unreadable'
  >;
  isQuitting?: () => boolean;
  markerStore: OptOutMarkerStore;
  resolveEndpointUrl: () => string;
  fetch: OptOutFetch;
  now?: () => number;
  random?: () => number;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const OPT_OUT_PING_MIN_DELAY_MS = 30_000;
export const OPT_OUT_PING_JITTER_MS = 5 * 60_000;
export const OPT_OUT_PING_UNKNOWN_RECHECK_MS = 10 * 60_000;
export const OPT_OUT_PING_RETRY_DELAYS_MS = [
  15 * 60_000,
  60 * 60_000,
  4 * 60 * 60_000,
] as const;
export const OPT_OUT_PING_REQUEST_TIMEOUT_MS = 30_000;
const SEND_DATE_CHECK_PASSES = 3;

export function utcDateOf(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

const UTC_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isUtcDate(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_DATE_PATTERN.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && utcDateOf(parsed) === value;
}

function startOfUtcDay(timestampMs: number): number {
  return Date.parse(`${utcDateOf(timestampMs)}T00:00:00.000Z`);
}

type PolicyReader = UsageAnalyticsOptOutPingOptions['policy'];

export function readPolicyOptOutState(policy: PolicyReader): OptOutState {
  const snapshot = policy.getUsageDataPolicySnapshot();
  const prohibition = snapshot.prohibitedBy.productAnalytics;
  if (prohibition?.preferencesUnreadable === true) {
    return { kind: 'unknown', cause: 'preferences-unreadable' };
  }
  if (policy.isConsentPending()) {
    return { kind: 'suppressed', cause: 'consent-pending' };
  }
  if (policy.wasAnalyticsDeclinedAtOnboarding()) {
    return { kind: 'suppressed', cause: 'declined-at-onboarding' };
  }
  if (!policy.hasWorkspaceContext()) {
    return { kind: 'unknown', cause: 'context-unknown' };
  }
  if (policy.isOrganizationPolicyUnreadable()) {
    return { kind: 'unknown', cause: 'org-policy-unreadable' };
  }
  if (snapshot.effective.productAnalytics) return { kind: 'on' };
  if (!snapshot.preferences.productAnalytics) {
    return { kind: 'off', reason: 'personal' };
  }
  if (prohibition !== undefined) return { kind: 'off', reason: 'org' };
  return { kind: 'unknown', cause: 'attribution-unknown' };
}

async function readOptOutState(
  options: UsageAnalyticsOptOutPingOptions,
): Promise<OptOutState> {
  const first = readPolicyOptOutState(options.policy);
  if (first.kind !== 'off') return first;
  const stored = await Promise.resolve()
    .then(() => options.readStoredProductAnalytics())
    .catch((): 'unconfirmed' => 'unconfirmed');
  if (stored === 'denial-journal-unreadable') {
    return { kind: 'unknown', cause: 'denial-journal-unreadable' };
  }
  const second = readPolicyOptOutState(options.policy);
  if (second.kind !== 'off') return second;
  const expected = second.reason === 'personal' ? 'denied' : 'allowed';
  if (stored !== expected) {
    return { kind: 'unknown', cause: 'preferences-unconfirmed' };
  }
  return second;
}

export interface UsageAnalyticsOptOutPingHandle {
  stop(): Promise<void>;
}

export function startUsageAnalyticsOptOutPing(
  options: UsageAnalyticsOptOutPingOptions,
): UsageAnalyticsOptOutPingHandle {
  const { channel } = options;
  if (
    channel === null ||
    !options.isPackaged ||
    !options.allowsAutomaticCall ||
    options.isQuitting?.() === true
  ) {
    return { stop: (): Promise<void> => Promise.resolve() };
  }
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let mode: 'idle' | 'pending-send' | 'busy' = 'busy';
  let failedSends = 0;
  let failedUtcDate: string | null = null;
  let changedWhileBusy = false;
  let sentUtcDate: string | null = null;
  let generation = 0;
  const inFlight = new Set<Promise<void>>();

  const jitter = (): number =>
    OPT_OUT_PING_MIN_DELAY_MS + random() * OPT_OUT_PING_JITTER_MS;

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const halted = (): boolean => {
    if (stopped) return true;
    if (options.isQuitting?.() !== true) return false;
    halt();
    return true;
  };

  const run = (step: () => Promise<void>): void => {
    const tracked: Promise<void> = step()
      .catch((): void => {
        if (halted()) return;
        wait(OPT_OUT_PING_UNKNOWN_RECHECK_MS + jitter(), 'cycle', ++generation);
      })
      .finally((): void => {
        inFlight.delete(tracked);
      });
    inFlight.add(tracked);
  };

  const wait = (
    delayMs: number,
    next: 'cycle' | 'send',
    expected: number,
  ): void => {
    clearTimer();
    mode = next === 'send' ? 'pending-send' : 'idle';
    timer = setTimeout((): void => {
      timer = null;
      if (halted() || generation !== expected) return;
      run(next === 'send' ? (): Promise<void> => send(expected) : cycle);
    }, delayMs);
    timer.unref?.();
  };

  const waitForNextUtcDay = (expected: number): void => {
    const nextMidnight = startOfUtcDay(now()) + DAY_MS;
    wait(Math.max(nextMidnight - now(), 0) + jitter(), 'cycle', expected);
  };

  const readMarker = (): Promise<MarkerRead> =>
    Promise.resolve()
      .then(() => options.markerStore.read())
      .catch((): MarkerRead => ({
        kind: 'unreadable',
        lastWrittenUtcDate: null,
      }));

  const writeMarker = async (utcDate: string): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await options.markerStore.write(utcDate);
        return;
      } catch {}
    }
  };

  const alreadySent = (marker: MarkerRead, today: string): boolean | null => {
    if (sentUtcDate === today) return true;
    switch (marker.kind) {
      case 'missing':
        return false;
      case 'unreadable':
        return marker.lastWrittenUtcDate !== null &&
          marker.lastWrittenUtcDate < today
          ? false
          : null;
      case 'present':
        return marker.utcDate === today;
    }
  };

  async function cycle(): Promise<void> {
    if (halted()) return;
    const expected = ++generation;
    mode = 'busy';
    changedWhileBusy = false;
    clearTimer();
    let today = '';
    let sent: boolean | null = null;
    for (let pass = 0; ; pass++) {
      if (pass >= SEND_DATE_CHECK_PASSES) {
        wait(OPT_OUT_PING_UNKNOWN_RECHECK_MS + jitter(), 'cycle', expected);
        return;
      }
      today = utcDateOf(now());
      if (failedUtcDate !== today) failedSends = 0;
      sent = alreadySent(await readMarker(), today);
      if (halted() || generation !== expected) return;
      if (utcDateOf(now()) === today) break;
    }
    if (sent !== false || failedSends > OPT_OUT_PING_RETRY_DELAYS_MS.length) {
      waitForNextUtcDay(expected);
      return;
    }
    const state = await readOptOutState(options);
    if (halted() || generation !== expected) return;
    if (state.kind !== 'off' && changedWhileBusy) {
      run(cycle);
      return;
    }
    if (state.kind === 'unknown') {
      wait(OPT_OUT_PING_UNKNOWN_RECHECK_MS + jitter(), 'cycle', expected);
      return;
    }
    if (state.kind === 'on' || state.kind === 'suppressed') {
      waitForNextUtcDay(expected);
      return;
    }
    const target = startOfUtcDay(now()) + random() * DAY_MS;
    wait(Math.max(target - now(), 0) + jitter(), 'send', expected);
  }

  async function send(expected: number): Promise<void> {
    mode = 'busy';
    let today = '';
    let state: OptOutState = { kind: 'unknown', cause: 'attribution-unknown' };
    for (let pass = 0; ; pass++) {
      if (pass >= SEND_DATE_CHECK_PASSES) {
        run(cycle);
        return;
      }
      today = utcDateOf(now());
      if (failedUtcDate !== today) failedSends = 0;
      const sent = alreadySent(await readMarker(), today);
      if (halted() || generation !== expected) return;
      if (sent !== false) {
        run(cycle);
        return;
      }
      state = await readOptOutState(options);
      if (halted() || generation !== expected) return;
      if (state.kind !== 'off') {
        run(cycle);
        return;
      }
      if (utcDateOf(now()) === today) break;
    }

    let ok = false;
    try {
      const body = UsageAnalyticsOptOutPingSchema.parse({
        reason: state.reason,
        channel,
      });
      const response = await options.fetch(options.resolveEndpointUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(OPT_OUT_PING_REQUEST_TIMEOUT_MS),
      });
      ok = response.status >= 200 && response.status < 300;
    } catch {
      ok = false;
    }
    if (ok) {
      sentUtcDate = today;
      await writeMarker(today);
      if (halted() || generation !== expected) return;
      run(cycle);
      return;
    }
    if (halted() || generation !== expected) return;
    const delay = OPT_OUT_PING_RETRY_DELAYS_MS[failedSends];
    failedSends += 1;
    failedUtcDate = today;
    if (utcDateOf(now()) !== today) {
      run(cycle);
      return;
    }
    if (delay === undefined) {
      waitForNextUtcDay(expected);
    } else {
      wait(delay + jitter(), 'send', expected);
    }
  }

  const unsubscribe = options.policy.subscribe((): void => {
    if (halted()) return;
    if (mode === 'busy') {
      changedWhileBusy = true;
      return;
    }
    if (mode === 'idle') {
      run(cycle);
      return;
    }
    if (readPolicyOptOutState(options.policy).kind !== 'off') run(cycle);
  });

  function halt(): void {
    stopped = true;
    generation += 1;
    clearTimer();
    unsubscribe();
  }

  const start = (): void => {
    if (!halted()) run(cycle);
  };
  Promise.resolve()
    .then(() => options.policy.whenSettled())
    .then(start, start);

  return {
    stop(): Promise<void> {
      halt();
      return Promise.allSettled([...inFlight]).then((): void => undefined);
    },
  };
}
