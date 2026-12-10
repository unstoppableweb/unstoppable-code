// One app-wide usage-limit lock per provider (CAN-9814).
//
// The latch in `ai-credits-quota-state.ts` stays the only record of whether a
// provider is limited. This module owns what happens while it is set: one
// usage check at the reported reset (plus a small jitter), then one every five
// minutes until the limit clears, with at most one check in flight per
// provider across the whole app. Every other caller (banner resume gates,
// scheduled resumes, later Bot routines and chats) reads the lock's latest
// result instead of making its own usage read.
//
// Every state change of the lock, and every latch write it makes, goes
// through `transition`. Rules:
// - 1, one clock: every reply, saved entry and joined check is judged by when
//   its read started, through the latch's `acceptsObservation`: the newest
//   limit and the last verified recovery refuse an older one. The lock keeps
//   no clock of its own. A native account switch reaches it as the latch's
//   `cleared` change. A routing or account change is not a barrier here
//   (CAN-9837 owns it).
// - 3, one surface: a check sets or extends Claude's limit only from Claude
//   Code windows, the scope of the limit it locks.
// - G: `gate` is the only place a check starts, so the automatic-read policy
//   and the one `nextCheckAt` apply to timer, restart and reader
//   checks alike, including readers queued behind an older check.
// - W: a waiter looks again by `wakeBy` (just after the next check settles)
//   or on `provider-clear`, never after a fixed sleep.
// - A release is `verified` only through the latch's `reconciled` change (the
//   canonical recovery check passed). Anything else, and every provider
//   without such a read (Codex), releases unverified at the reset (or five
//   minutes after the limit), so one waiting item tries first.
// - A check that finds a later reset extends the latch's `resetsAt` too.
//
// A release emits one `provider-clear` event. The schedule is saved so a
// restart resumes it without a burst of checks.

import { readFile } from 'node:fs/promises';
import { classifySubscriptionUsage } from '@canopy/desktop-shared/lib/subscription-usage';
import type { ProviderUsageSummary } from '@canopy/desktop-shared/types';
import {
  acceptsObservation,
  clearProviderQuotaReached,
  isProviderQuotaReached,
  markProviderQuotaReached,
  peekProviderQuotaReached,
  seedProviderQuotaRecovery,
  startQuotaObservation,
  subscribeProviderQuotaChanges,
  type ProviderQuotaChange,
  type QuotaObservation,
} from './ai-credits-quota-state';
import { peekNativeAccountKey } from './native-account-change';
import { writeFileAtomically } from '../lib/atomic-file';
import { getProviderUsageLockFilePath } from '../lib/paths';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { allowsAutomaticCall } from '../local-only/policy';

export type UsageLockProvider = 'claude' | 'codex';
const PROVIDERS: readonly UsageLockProvider[] = ['claude', 'codex'];

/** Cadence of checks while a provider stays limited. */
export const USAGE_LOCK_CHECK_INTERVAL_MS = 5 * 60_000;
/** How long a check's result answers every caller without another read. */
export const USAGE_LOCK_RESULT_FRESH_MS = 5 * 60_000;
/** A check at a reported reset waits 5–35 s past it. */
const RESET_JITTER_MIN_MS = 5_000;
const RESET_JITTER_SPAN_MS = 30_000;
/** A check without a reply by then is an unknown outcome. */
const CHECK_TIMEOUT_MS = 30_000;
/** A waiter looks again this long after a check starts: it has settled. */
const CHECK_SETTLE_MS = CHECK_TIMEOUT_MS + 5_000;
/** Timers longer than this re-arm, so a weekly reset never overflows one. */
const MAX_TIMER_MS = 60 * 60_000;

/**
 * What one usage check found. `observed` is when the usage read behind it
 * started (rule 1); a joined read may have started before the check.
 * - `available`: the read shows allowance. It releases verified only through
 *   the latch's `reconciled` change, which the read itself makes when it
 *   passes the canonical recovery check; otherwise it counts as unverified.
 * - `limited`: the read shows a window still used up, with its reset if known.
 * - `unknown`: no usable reply (failed, timed out, stale). Retry in 5 minutes.
 * - `unverifiable`: this provider or route has no read that can clear the
 *   limit. Release unverified once the planned time is reached. Without
 *   `observed` it speaks from the check's start.
 */
export type UsageLockProbeResult =
  | { kind: 'available'; observed: QuotaObservation }
  | { kind: 'limited'; observed: QuotaObservation; resetsAt?: number }
  | { kind: 'unknown' }
  | { kind: 'unverifiable'; observed?: QuotaObservation };

export interface ProviderUsageLockState {
  provider: UsageLockProvider;
  /** Limited, or past its reset and waiting for the check that releases it. */
  locked: boolean;
  resetsAt?: number;
  nextCheckAt?: number;
  checking: boolean;
  lastCheckedAt?: number;
  /**
   * While locked: when a waiter should look again, just after the next check
   * settles. Waiters also wake on `provider-clear`.
   */
  wakeBy?: number;
}

/** A reader's own freshness window (rule F). */
export interface ReadThroughLockOptions {
  /**
   * The oldest read this caller accepts, from when the read started. Without
   * it, any result the lock still reuses answers.
   */
  maxAgeMs?: number;
}

export interface ProviderClearEvent {
  provider: UsageLockProvider;
  releasedAt: number;
  /**
   * True only when a usage read passed the canonical recovery check (every
   * known window covered and available) and reconciled the latch. False when
   * the lock released without one (an account switch, a provider or build
   * with no trusted read, a partial read): a subscriber should let one waiting
   * item try first.
   */
  verified: boolean;
}

interface SavedProviderLock {
  reachedAt: number;
  resetsAt?: number;
  nextCheckAt: number;
  /** The native account the limit was seen on, when known. */
  account?: string;
}
type SavedLocks = Partial<Record<UsageLockProvider, SavedProviderLock>>;

/**
 * The durable native-account record: the last account, its last change and
 * its last verified recovery (the latch's restart barriers).
 */
interface KnownAccount {
  accountKey?: string;
  changedAt?: number;
  subscriptionRestoredAt?: number;
}
type KnownAccounts = Partial<Record<UsageLockProvider, KnownAccount>>;

export interface ProviderUsageLockDependencies {
  now: () => number;
  random: () => number;
  probe: (
    provider: UsageLockProvider,
    check: QuotaObservation,
  ) => Promise<UsageLockProbeResult>;
  /** The native account the app now sees, when known. */
  currentAccount: (provider: UsageLockProvider) => string | undefined;
  /** Whether a timer or restart check may make a network read. */
  allowsAutomaticRead: () => boolean;
  load: () => Promise<SavedLocks>;
  /** The durable native-account record (preferences). */
  loadAccounts: () => Promise<KnownAccounts>;
  save: (locks: SavedLocks) => Promise<void>;
  log: (message: string, context?: unknown) => void;
}

interface CheckResult {
  /** When the read behind it started (rule 1). */
  observed: QuotaObservation;
  /**
   * Whether the read behind it published the summary readers then see. An
   * `unknown` reply, or one without its own read, speaks from the check's
   * start, so it vouches for no summary's age (rule F).
   */
  published: boolean;
  completedAt: number;
  kind: UsageLockProbeResult['kind'];
}

type GateReason = 'scheduled' | 'read';

interface Slot {
  held: boolean;
  reachedAt?: number;
  resetsAt?: number;
  /** The account the held limit was seen on, when known. */
  account?: string;
  nextCheckAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: { check: QuotaObservation; promise: Promise<void> };
  queued?: Promise<void>;
  queuedRead?: boolean;
  lastResult?: CheckResult;
}

/** Everything that can change a provider's lock; see `transition`. */
type LockEvent =
  | { type: 'restore'; saved: SavedProviderLock; known?: KnownAccount }
  | { type: 'latch'; change: ProviderQuotaChange }
  | { type: 'check-started'; startedAt: number }
  | { type: 'result'; result: UsageLockProbeResult; check: QuotaObservation }
  | { type: 'no-read' };

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parseSaved(value: unknown): SavedLocks {
  const saved: SavedLocks = {};
  if (value === null || typeof value !== 'object') return saved;
  const providers: unknown = Reflect.get(value, 'providers');
  if (
    Reflect.get(value, 'version') !== 2 ||
    providers === null ||
    typeof providers !== 'object'
  )
    return saved;
  for (const provider of PROVIDERS) {
    const entry: unknown = Reflect.get(providers, provider);
    if (entry === null || typeof entry !== 'object') continue;
    const reachedAt: unknown = Reflect.get(entry, 'reachedAt');
    const resetsAt: unknown = Reflect.get(entry, 'resetsAt');
    const nextCheckAt: unknown = Reflect.get(entry, 'nextCheckAt');
    const account: unknown = Reflect.get(entry, 'account');
    if (!finite(reachedAt) || !finite(nextCheckAt)) continue;
    saved[provider] = {
      reachedAt,
      nextCheckAt,
      ...(finite(resetsAt) ? { resetsAt } : {}),
      ...(typeof account === 'string' && account ? { account } : {}),
    };
  }
  return saved;
}

export class ProviderUsageLock {
  private readonly slots = new Map<UsageLockProvider, Slot>();
  private readonly clearListeners = new Set<
    (event: ProviderClearEvent) => void
  >();
  private unsubscribeLatch: (() => void) | undefined;
  private saveChain: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly deps: ProviderUsageLockDependencies) {
    for (const provider of PROVIDERS) this.slots.set(provider, { held: false });
  }

  /**
   * Follow the latch, adopt a limit already recorded this session, then pick
   * up the saved schedule. A limit recorded live wins over a saved one.
   */
  async start(): Promise<void> {
    this.stopped = false;
    this.unsubscribeLatch ??= subscribeProviderQuotaChanges(
      (provider, change) => {
        if (provider === 'claude' || provider === 'codex')
          this.transition(provider, { type: 'latch', change });
      },
    );
    for (const provider of PROVIDERS) {
      if (peekProviderQuotaReached(provider))
        this.transition(provider, { type: 'latch', change: 'marked' });
    }
    const [saved, known] = await Promise.all([
      this.deps.load().catch((error: unknown): SavedLocks => {
        this.deps.log('usage-limit lock: saved schedule unreadable', error);
        return {};
      }),
      this.deps.loadAccounts().catch((): KnownAccounts => ({})),
    ]);
    if (this.stopped) return;
    let restored = false;
    for (const provider of PROVIDERS) {
      // The durable barriers, whether or not the account tracking's own
      // startup seed has read them yet (rule 1: restore after a recovery or
      // an account change recorded before the restart).
      const record = known[provider];
      if (record) seedProviderQuotaRecovery(provider, record);
      const entry = saved[provider];
      if (!entry || this.slot(provider).held) continue;
      this.transition(provider, {
        type: 'restore',
        saved: entry,
        known: known[provider],
      });
      restored = true;
    }
    if (restored) this.persist();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribeLatch?.();
    this.unsubscribeLatch = undefined;
    for (const slot of this.slots.values()) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = undefined;
    }
  }

  getState(provider: UsageLockProvider): ProviderUsageLockState {
    const slot = this.slot(provider);
    return {
      provider,
      locked: slot.held || this.latchActive(provider),
      ...(slot.held && slot.resetsAt !== undefined
        ? { resetsAt: slot.resetsAt }
        : {}),
      ...(slot.held && slot.nextCheckAt !== undefined
        ? { nextCheckAt: slot.nextCheckAt }
        : {}),
      checking: slot.inFlight !== undefined,
      ...(slot.lastResult
        ? { lastCheckedAt: slot.lastResult.completedAt }
        : {}),
      ...(slot.held
        ? {
            wakeBy:
              Math.max(
                this.deps.now(),
                slot.inFlight ? 0 : (slot.nextCheckAt ?? 0),
              ) + CHECK_SETTLE_MS,
          }
        : {}),
    };
  }

  /** One event per release. Subscribers must be idempotent. */
  subscribeProviderClear(
    listener: (event: ProviderClearEvent) => void,
  ): () => void {
    this.clearListeners.add(listener);
    return () => {
      this.clearListeners.delete(listener);
    };
  }

  /**
   * Whether the latest check still answers for this provider: under five
   * minutes old, and its read is still accepted for what it found (rule 1):
   * a limit found after the last recovery, anything else after the newest
   * limit. With `maxAgeMs` (rule F), it must also have published the
   * summary from a read that started less than that long ago, so the summary
   * is at least that fresh.
   */
  isResultFresh(provider: UsageLockProvider, maxAgeMs?: number): boolean {
    const result = this.slot(provider).lastResult;
    const now = this.deps.now();
    return (
      result !== undefined &&
      now - result.completedAt < USAGE_LOCK_RESULT_FRESH_MS &&
      (maxAgeMs === undefined ||
        (result.published && now - result.observed.startedAt < maxAgeMs)) &&
      acceptsObservation(
        provider,
        result.kind === 'limited' ? 'set' : 'release',
        result.observed,
      )
    );
  }

  /**
   * A caller that needs the provider's usage: reuse the fresh result, else
   * pass the gate (rule G). While the lock is held that joins the current
   * check or runs the scheduled one once it is due, and otherwise returns
   * at once with the latest result; the caller looks again by `wakeBy`. The
   * read updates the observability summary the caller then reads.
   *
   * Rule F: the caller owns freshness. A caller that judges the summary
   * against its own window passes it as `maxAgeMs`; an older result then
   * goes through the gate too, which joins a check in flight rather than
   * starting a second read.
   */
  async readThroughLock(
    provider: UsageLockProvider,
    options: ReadThroughLockOptions = {},
  ): Promise<void> {
    if (this.isResultFresh(provider, options.maxAgeMs)) return;
    await this.gate(provider, 'read');
  }

  /**
   * The latch's limit without evicting an expired one: `getState` has no side
   * effects.
   */
  private latchActive(provider: UsageLockProvider): boolean {
    const latch = peekProviderQuotaReached(provider);
    return (
      latch !== undefined &&
      (latch.resetsAt === undefined || this.deps.now() < latch.resetsAt)
    );
  }

  private slot(provider: UsageLockProvider): Slot {
    let slot = this.slots.get(provider);
    if (!slot) {
      slot = { held: false };
      this.slots.set(provider, slot);
    }
    return slot;
  }

  private jitter(): number {
    return (
      RESET_JITTER_MIN_MS +
      Math.floor(this.deps.random() * RESET_JITTER_SPAN_MS)
    );
  }

  /** When a lock with no verifying read may release unverified. */
  private noReadReleaseAt(slot: Slot, now: number): number {
    return (
      slot.resetsAt ?? (slot.reachedAt ?? now) + USAGE_LOCK_CHECK_INTERVAL_MS
    );
  }

  /**
   * The lock's only state transition. Latch writes the lock makes happen
   * here too, each judged by the latch (rule 1).
   */
  private transition(provider: UsageLockProvider, event: LockEvent): void {
    const slot = this.slot(provider);
    const now = this.deps.now();
    switch (event.type) {
      case 'restore': {
        const { saved, known } = event;
        const account = this.deps.currentAccount(provider) ?? known?.accountKey;
        // A saved limit from another account, one seen at or before the
        // recorded account change (as the pipeline reason replay checks), or
        // one that started before the last verified recovery (rule 1), is
        // not restored.
        if (
          (saved.account !== undefined &&
            account !== undefined &&
            saved.account !== account) ||
          (known?.changedAt !== undefined &&
            saved.reachedAt <= known.changedAt) ||
          !acceptsObservation(
            provider,
            'set',
            startQuotaObservation(saved.reachedAt),
          )
        ) {
          this.deps.log(
            `usage-limit lock: ${provider} dropped a saved limit from another account, before an account change or before a recovery`,
          );
          return;
        }
        slot.held = true;
        slot.reachedAt = saved.reachedAt;
        slot.resetsAt = saved.resetsAt;
        slot.account = saved.account;
        // A due check waits a jitter past startup, so a restart makes one
        // check per provider, not one per waiting item.
        slot.nextCheckAt = Math.max(saved.nextCheckAt, now + this.jitter());
        if (saved.resetsAt === undefined || saved.resetsAt > now)
          markProviderQuotaReached(
            provider,
            saved.resetsAt,
            startQuotaObservation(saved.reachedAt),
          );
        this.arm(provider);
        this.deps.log(`usage-limit lock: ${provider} restored`, {
          resetsAt: saved.resetsAt,
          nextCheckAt: slot.nextCheckAt,
        });
        return;
      }
      case 'latch':
        switch (event.change) {
          case 'marked': {
            const latch = peekProviderQuotaReached(provider);
            if (!latch) return;
            const wasHeld = slot.held;
            const resetChanged = slot.resetsAt !== latch.resetsAt;
            // A new limit: reads started before it no longer answer, by the
            // latch's newest-limit barrier.
            if (!wasHeld || slot.reachedAt !== latch.reachedAt)
              slot.account =
                this.deps.currentAccount(provider) ??
                (wasHeld ? slot.account : undefined);
            slot.held = true;
            slot.reachedAt = latch.reachedAt;
            slot.resetsAt = latch.resetsAt;
            if (wasHeld && !resetChanged && slot.nextCheckAt !== undefined) {
              this.persist();
              return;
            }
            this.plan(
              provider,
              latch.resetsAt !== undefined
                ? Math.max(latch.resetsAt, now) + this.jitter()
                : now + USAGE_LOCK_CHECK_INTERVAL_MS,
            );
            return;
          }
          case 'reconciled':
            // The canonical recovery check passed for a read that started
            // after the newest limit (rule 1).
            this.release(provider, true);
            return;
          case 'cleared':
            // An explicit invalidation: a native account switch releases the
            // lock, with or without a latch entry left to clear.
            this.release(provider, false);
            return;
          case 'expired':
            // The reset passed. The planned check at the reset confirms it
            // before waiting work wakes.
            return;
        }
        return;
      case 'check-started':
        // The default next step; the check's result may move it.
        if (slot.held)
          this.plan(provider, event.startedAt + USAGE_LOCK_CHECK_INTERVAL_MS);
        return;
      case 'no-read': {
        if (!slot.held) return;
        const releaseAt = this.noReadReleaseAt(slot, now);
        if (now >= releaseAt) {
          this.deps.log(
            `usage-limit lock: ${provider} automatic usage reads are off; releasing at the reset`,
          );
          this.releaseUnverified(provider);
        } else this.plan(provider, releaseAt);
        return;
      }
      case 'result':
        this.applyResult(provider, event, now);
        return;
    }
  }

  private applyResult(
    provider: UsageLockProvider,
    event: Extract<LockEvent, { type: 'result' }>,
    now: number,
  ): void {
    const slot = this.slot(provider);
    const { result } = event;
    const observed =
      result.kind === 'unknown'
        ? event.check
        : (result.observed ?? event.check);
    // Rule 1: a reply whose read started before a barrier for what it found
    // changes nothing; the newer limit or the recovery already planned the
    // next step.
    if (
      !acceptsObservation(
        provider,
        result.kind === 'limited' ? 'set' : 'release',
        observed,
      )
    ) {
      this.deps.log(
        `usage-limit lock: ${provider} ignored a reply from before a newer limit or a recovery`,
      );
      return;
    }
    this.deps.log(`usage-limit lock: ${provider} check found ${result.kind}`);
    const published =
      result.kind !== 'unknown' && result.observed !== undefined;
    const record = (): void => {
      slot.lastResult = {
        observed,
        published,
        completedAt: now,
        kind: result.kind,
      };
    };
    if (!slot.held) {
      record();
      return;
    }
    // Evicts an entry whose reset has passed.
    const latch = isProviderQuotaReached(provider)
      ? peekProviderQuotaReached(provider)
      : undefined;
    let releaseNow = false;
    switch (result.kind) {
      case 'limited': {
        const resetsAt =
          result.resetsAt !== undefined && result.resetsAt > now
            ? result.resetsAt
            : undefined;
        // Set the latch again past its reset, and extend it when the read
        // found a later reset, so routing and the lock agree.
        if (
          !latch ||
          (resetsAt !== undefined &&
            (latch.resetsAt === undefined || resetsAt > latch.resetsAt))
        )
          markProviderQuotaReached(provider, resetsAt, observed);
        break;
      }
      case 'unknown':
        break;
      case 'available':
      case 'unverifiable':
        // Not verified: a verified recovery already released the lock through
        // `reconciled`. Only at the reset, or five minutes after a limit
        // without one: a check never releases early on no evidence.
        releaseNow = now >= this.noReadReleaseAt(slot, now);
        break;
    }
    // After any latch extension, so the result answers for the limit it saw.
    record();
    if (releaseNow) {
      this.releaseUnverified(provider);
      return;
    }
    // Before a known reset, the next check is at the reset.
    if (slot.held && slot.resetsAt !== undefined && slot.resetsAt > now)
      this.plan(provider, slot.resetsAt + this.jitter());
  }

  private plan(provider: UsageLockProvider, at: number): void {
    const slot = this.slot(provider);
    slot.nextCheckAt = at;
    this.arm(provider);
    this.persist();
  }

  private arm(provider: UsageLockProvider): void {
    const slot = this.slot(provider);
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    if (!slot.held || slot.nextCheckAt === undefined || this.stopped) return;
    const delay = Math.min(
      Math.max(0, slot.nextCheckAt - this.deps.now()),
      MAX_TIMER_MS,
    );
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      void this.gate(provider, 'scheduled');
    }, delay);
    slot.timer.unref?.();
  }

  /**
   * Rule G: the only place a check starts. A check in flight that started
   * after the newest limit is joined; an older one is
   * waited out (rule 1), then every
   * caller that arrived meanwhile comes back through here once. While the
   * lock is held a check starts only when `nextCheckAt` is due, and reads
   * only when the automatic-call policy allows. While it is not, a reader's
   * on-demand read keeps its earlier behaviour.
   */
  private gate(provider: UsageLockProvider, reason: GateReason): Promise<void> {
    const slot = this.slot(provider);
    if (this.stopped) return Promise.resolve();
    const inFlight = slot.inFlight;
    if (inFlight) {
      // Rule 1: a check started after the newest limit answers for now; an
      // older one is waited out.
      if (acceptsObservation(provider, 'release', inFlight.check))
        return inFlight.promise;
      slot.queuedRead ||= reason === 'read';
      slot.queued ??= inFlight.promise.then(() => {
        const queuedReason: GateReason = slot.queuedRead ? 'read' : reason;
        slot.queued = undefined;
        slot.queuedRead = false;
        return this.gate(provider, queuedReason);
      });
      return slot.queued;
    }
    if (!slot.held)
      return reason === 'read'
        ? this.startCheck(provider, reason)
        : Promise.resolve();
    if (slot.nextCheckAt === undefined) return Promise.resolve();
    if (this.deps.now() < slot.nextCheckAt) {
      this.arm(provider);
      return Promise.resolve();
    }
    if (!this.deps.allowsAutomaticRead()) {
      this.transition(provider, { type: 'no-read' });
      return Promise.resolve();
    }
    return this.startCheck(provider, reason);
  }

  /** Starts one check; only `gate` calls this. */
  private startCheck(
    provider: UsageLockProvider,
    reason: GateReason,
  ): Promise<void> {
    const slot = this.slot(provider);
    const check = startQuotaObservation(this.deps.now());
    this.deps.log(`usage-limit lock: ${provider} check (${reason})`);
    this.transition(provider, {
      type: 'check-started',
      startedAt: check.startedAt,
    });
    const promise = this.runProbe(provider, check)
      .then((result) => {
        this.transition(provider, { type: 'result', result, check });
      })
      .catch((error: unknown) => {
        this.deps.log(`usage-limit lock: ${provider} check failed`, error);
      })
      .finally(() => {
        if (slot.inFlight?.promise === promise) slot.inFlight = undefined;
      });
    slot.inFlight = { check, promise };
    return promise;
  }

  private async runProbe(
    provider: UsageLockProvider,
    check: QuotaObservation,
  ): Promise<UsageLockProbeResult> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.deps.probe(provider, check),
        new Promise<UsageLockProbeResult>((resolve) => {
          timeout = setTimeout(
            () => resolve({ kind: 'unknown' }),
            CHECK_TIMEOUT_MS,
          );
          timeout.unref?.();
        }),
      ]);
    } catch (error) {
      this.deps.log(`usage-limit lock: ${provider} check failed`, error);
      return { kind: 'unknown' };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /**
   * Release without a verifying read. The latch clears first, so a
   * `provider-clear` listener already routes to the provider.
   */
  private releaseUnverified(provider: UsageLockProvider): void {
    clearProviderQuotaReached(provider);
    this.release(provider, false);
  }

  private release(provider: UsageLockProvider, verified: boolean): void {
    const slot = this.slot(provider);
    if (!slot.held) return;
    slot.held = false;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    slot.nextCheckAt = undefined;
    slot.resetsAt = undefined;
    slot.reachedAt = undefined;
    slot.account = undefined;
    this.persist();
    const event: ProviderClearEvent = {
      provider,
      releasedAt: this.deps.now(),
      verified,
    };
    this.deps.log(`usage-limit lock: ${provider} released`, { verified });
    for (const listener of [...this.clearListeners]) {
      try {
        listener(event);
      } catch (error) {
        this.deps.log(
          'usage-limit lock: provider-clear listener failed',
          error,
        );
      }
    }
  }

  private persist(): void {
    const locks: SavedLocks = {};
    for (const provider of PROVIDERS) {
      const slot = this.slot(provider);
      if (
        !slot.held ||
        slot.reachedAt === undefined ||
        slot.nextCheckAt === undefined
      )
        continue;
      locks[provider] = {
        reachedAt: slot.reachedAt,
        nextCheckAt: slot.nextCheckAt,
        ...(slot.resetsAt !== undefined ? { resetsAt: slot.resetsAt } : {}),
        ...(slot.account !== undefined ? { account: slot.account } : {}),
      };
    }
    this.saveChain = this.saveChain
      .then(() => this.deps.save(locks))
      .catch((error: unknown) => {
        this.deps.log('usage-limit lock: saving the schedule failed', error);
      });
  }

  /** Test seam: wait for queued saves. */
  whenSaved(): Promise<void> {
    return this.saveChain;
  }
}

/**
 * The check: the native usage read (no model call). Only Claude's read can
 * clear a limit, and only through the canonical recovery check inside it
 * (`recordNativeSubscriptionRestored` reconciles the latch, refusing a read
 * from before the newest limit). Codex's read can only confirm a limit is
 * still on. The result carries when the read behind the summary started (rule 1), which a joined refresh may put before
 * the check; the summary itself must have been published since the check
 * started.
 */
export function createNativeUsageProbe(
  getReader: () => Promise<NativeUsageReader>,
): ProviderUsageLockDependencies['probe'] {
  return async (provider, check) =>
    probeNativeUsage(await getReader(), provider, check.startedAt);
}

/** The observability service's native usage read, as the check uses it. */
export interface NativeUsageReader {
  refreshProviderUsage: (
    provider: UsageLockProvider,
    options: { joinInFlight: boolean },
  ) => Promise<void>;
  nativeUsageForResume: (provider: UsageLockProvider) => ProviderUsageSummary;
  nativeUsageReadObservation: (
    provider: UsageLockProvider,
  ) => QuotaObservation | undefined;
}

async function probeNativeUsage(
  service: NativeUsageReader,
  provider: UsageLockProvider,
  startedAt: number,
): Promise<UsageLockProbeResult> {
  await service.refreshProviderUsage(provider, { joinInFlight: true });
  const summary = service.nativeUsageForResume(provider);
  if (
    summary.authState === 'unauthenticated' ||
    summary.errorInfo?.kind === 'auth' ||
    summary.errorInfo?.kind === 'unsupported'
  )
    return { kind: 'unverifiable' };
  const updatedAt = Date.parse(summary.lastUpdatedAt ?? '');
  const observed = service.nativeUsageReadObservation(provider);
  if (
    summary.authState !== 'authenticated' ||
    summary.error !== undefined ||
    summary.errorInfo !== undefined ||
    !Number.isFinite(updatedAt) ||
    updatedAt < startedAt ||
    observed === undefined
  )
    return { kind: 'unknown' };
  // Rule 3: Claude's lock follows Claude Code windows only, the scope of the
  // limit a Claude Code turn hits; Cowork or OAuth-apps windows never set or
  // extend it.
  const usage = classifySubscriptionUsage({
    provider,
    rateLimits: summary.rateLimits,
    ...(provider === 'claude' ? { surface: 'claude-code' } : {}),
  });
  if (usage.status === 'limited')
    return {
      kind: 'limited',
      observed,
      ...(usage.resetsAt !== undefined ? { resetsAt: usage.resetsAt } : {}),
    };
  if (provider !== 'claude') return { kind: 'unverifiable', observed };
  return usage.status === 'available'
    ? { kind: 'available', observed }
    : { kind: 'unknown' };
}

async function loadSavedLocks(): Promise<SavedLocks> {
  try {
    return parseSaved(
      JSON.parse(await readFile(getProviderUsageLockFilePath(), 'utf8')),
    );
  } catch {
    return {};
  }
}

async function loadKnownAccounts(): Promise<KnownAccounts> {
  const { readPreferencesFile } = await import('../lib/preferences-store');
  const accounts = (await readPreferencesFile()).nativeProviderAccounts;
  const known: KnownAccounts = {};
  for (const provider of PROVIDERS) {
    const entry = accounts?.[provider];
    if (!entry) continue;
    known[provider] = {
      accountKey: entry.accountKey,
      ...(entry.changedAt !== undefined ? { changedAt: entry.changedAt } : {}),
      ...(entry.subscriptionRestoredAt !== undefined
        ? { subscriptionRestoredAt: entry.subscriptionRestoredAt }
        : {}),
    };
  }
  return known;
}

async function saveLocks(locks: SavedLocks): Promise<void> {
  await writeFileAtomically(
    getProviderUsageLockFilePath(),
    `${JSON.stringify({ version: 2, providers: locks })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
}

export function createProviderUsageLock(
  overrides: Partial<ProviderUsageLockDependencies> = {},
): ProviderUsageLock {
  return new ProviderUsageLock({
    now: () => Date.now(),
    random: () => Math.random(),
    probe: createNativeUsageProbe(async () => {
      const { getObservabilityService } = await import('../observability');
      return getObservabilityService();
    }),
    currentAccount: peekNativeAccountKey,
    allowsAutomaticRead: () => allowsAutomaticCall('usage.anthropic-poll'),
    load: loadSavedLocks,
    loadAccounts: loadKnownAccounts,
    save: saveLocks,
    log: (message, context) => {
      if (message.includes('failed') || message.includes('unreadable'))
        logMainProcessWarn(message, context);
      else logMainProcessInfo(message, context);
    },
    ...overrides,
  });
}

let lock: ProviderUsageLock | undefined;
let started: Promise<void> | undefined;

/** The app's lock. Callers before startup share it; startup starts it. */
export function getProviderUsageLock(): ProviderUsageLock {
  lock ??= createProviderUsageLock();
  return lock;
}

/** Start the app's lock (main startup). Returns its disposer. */
export function startProviderUsageLock(): () => void {
  const current = getProviderUsageLock();
  started = current.start().catch((error: unknown) => {
    logMainProcessWarn('usage-limit lock: start failed', error);
  });
  return () => current.stop();
}

/**
 * Settles once the app's lock has restored its saved schedule (or failed
 * to); undefined until startup starts it (CAN-9815).
 */
export function whenProviderUsageLockStarted(): Promise<void> | undefined {
  return started;
}

// The stable API for routines and Bot chats (CAN-9815, CAN-8505).

export function getProviderUsageLockState(
  provider: UsageLockProvider,
): ProviderUsageLockState {
  return getProviderUsageLock().getState(provider);
}

export function subscribeProviderClear(
  listener: (event: ProviderClearEvent) => void,
): () => void {
  return getProviderUsageLock().subscribeProviderClear(listener);
}
