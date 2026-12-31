import { readFile } from 'node:fs/promises';
import { classifySubscriptionUsage } from '@canopy/desktop-shared/lib/subscription-usage';
import type { ProviderUsageSummary } from '@canopy/desktop-shared/types';
import type { UsageLockReply } from '@canopy/protocol/canopy-core';
import {
  usageSnapshot,
  observeUsageLock,
  requestUsageLock,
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
/** Bound the native read even if its underlying transport stalls. */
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

// Only the native reader, timers and existing v2 schedule file live here.
// The worker grants checks, judges observations and reports release events.
export class ProviderUsageLock {
  private readonly timers = new Map<
    UsageLockProvider,
    ReturnType<typeof setTimeout>
  >();
  private readonly probes = new Map<UsageLockProvider, Promise<void>>();
  private readonly clearListeners = new Set<
    (event: ProviderClearEvent) => void
  >();
  private saveChain = Promise.resolve();
  private unsubscribe: (() => void) | undefined;
  private stopped = false;
  private loaded = false;
  private saved = '';
  constructor(private readonly deps: ProviderUsageLockDependencies) {}
  async start(): Promise<void> {
    this.stopped = false;
    this.unsubscribe ??= observeUsageLock((provider, reply) => {
      if (provider !== 'claude' && provider !== 'codex') return;
      this.arm(provider);
      if (this.loaded) this.persist();
      if (reply.released)
        for (const listener of this.clearListeners) {
          try {
            listener({ provider, ...reply.released });
          } catch (error) {
            this.deps.log(
              'usage-limit lock: provider-clear listener failed',
              error,
            );
          }
        }
    });
    await this.restore();
  }
  async restore(): Promise<void> {
    await this.saveChain;
    const [saved, known] = await Promise.all([
      this.deps.load().catch((error: unknown): SavedLocks => {
        this.deps.log('usage-limit lock: saved schedule unreadable', error);
        return {};
      }),
      this.deps.loadAccounts().catch((): KnownAccounts => ({})),
    ]);
    for (const provider of PROVIDERS) {
      if (this.stopped) return;
      await requestUsageLock(
        provider,
        {
          kind: 'restore',
          saved: this.loaded ? usageSnapshot(provider)?.held : saved[provider],
          known: known[provider],
        },
        this.deps.currentAccount(provider),
      );
    }
    if (this.stopped) return;
    this.loaded = true;
    this.persist();
  }
  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
  getState(provider: UsageLockProvider): ProviderUsageLockState {
    const snapshot = usageSnapshot(provider);
    const held = snapshot?.held;
    return {
      provider,
      locked: held !== undefined,
      checking: snapshot?.checking ?? false,
      ...(held?.resetsAt !== undefined ? { resetsAt: held.resetsAt } : {}),
      ...(snapshot?.lastCheckedAt !== undefined
        ? { lastCheckedAt: snapshot.lastCheckedAt }
        : {}),
      ...(held
        ? {
            nextCheckAt: held.nextCheckAt,
            wakeBy:
              Math.max(
                this.deps.now(),
                snapshot?.checking ? 0 : held.nextCheckAt,
              ) + CHECK_SETTLE_MS,
          }
        : {}),
    };
  }
  subscribeProviderClear(
    listener: (event: ProviderClearEvent) => void,
  ): () => void {
    this.clearListeners.add(listener);
    return () => {
      this.clearListeners.delete(listener);
    };
  }
  isResultFresh(provider: UsageLockProvider, maxAgeMs?: number): boolean {
    const state = usageSnapshot(provider);
    const now = this.deps.now();
    return (
      state?.freshUntil !== undefined &&
      now < state.freshUntil &&
      (maxAgeMs === undefined ||
        (state.publishedAt !== undefined && now - state.publishedAt < maxAgeMs))
    );
  }
  readThroughLock(
    provider: UsageLockProvider,
    options: ReadThroughLockOptions = {},
  ): Promise<void> {
    return this.gate(provider, false, options.maxAgeMs);
  }
  private arm(provider: UsageLockProvider, retry = false): void {
    clearTimeout(this.timers.get(provider));
    const snapshot = usageSnapshot(provider);
    if (!snapshot?.held || this.stopped) return;
    const delay =
      retry || snapshot.checking
        ? CHECK_SETTLE_MS
        : Math.min(
            MAX_TIMER_MS,
            Math.max(0, snapshot.held.nextCheckAt - this.deps.now()),
          );
    const timer = setTimeout(() => {
      void this.gate(provider, true);
    }, delay);
    timer.unref?.();
    this.timers.set(provider, timer);
  }
  private async gate(
    provider: UsageLockProvider,
    scheduled: boolean,
    maxAgeMs?: number,
  ): Promise<void> {
    if (this.stopped) return;
    try {
      const reply = await requestUsageLock(provider, {
        kind: 'check',
        scheduled,
        maxAgeMs,
        automatic: this.deps.allowsAutomaticRead(),
      });
      if (reply.check) {
        const probe = this.probe(provider, reply.check);
        this.probes.set(provider, probe);
        try {
          await probe;
        } finally {
          if (this.probes.get(provider) === probe) this.probes.delete(provider);
        }
      } else if (reply.checking) {
        const prior = this.probes.get(provider);
        if (prior) {
          await prior;
          if (reply.retryAfterCheck)
            await this.gate(provider, scheduled, maxAgeMs);
        }
      }
    } catch (error) {
      this.deps.log('usage-limit lock: check failed', error);
      this.arm(provider, true);
    }
  }
  private async probe(
    provider: UsageLockProvider,
    check: NonNullable<UsageLockReply['check']>,
  ): Promise<void> {
    const result = await this.runProbe(provider, {
      startedAt: check.startedAt,
    });
    await requestUsageLock(
      provider,
      { kind: 'settle', token: check.token, result },
      this.deps.currentAccount(provider),
    );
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

  private persist(): void {
    const locks: SavedLocks = {};
    for (const provider of PROVIDERS) {
      const held = usageSnapshot(provider)?.held;
      if (held) locks[provider] = held;
    }
    const key = JSON.stringify(locks);
    if (key === this.saved) return;
    this.saved = key;
    this.saveChain = this.saveChain
      .then(() => this.deps.save(locks))
      .catch((error: unknown) => {
        this.saved = '';
        this.deps.log('usage-limit lock: saving the schedule failed', error);
      });
  }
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
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  const reportFailure = (error: unknown): void => {
    logMainProcessWarn('usage-limit lock: restore failed', error);
  };
  started = import('./daemon-usage-lock-route')
    .then(({ onUsageLockLease }) => {
      if (disposed) return;
      // A replacement daemon starts cold. Re-present the confirmed schedule and
      // account barriers. Repeated restores on the same daemon are idempotent.
      unsubscribe = onUsageLockLease(() => {
        started = started?.then(() => current.restore()).catch(reportFailure);
      });
      return current.start();
    })
    .catch(reportFailure);
  return () => {
    disposed = true;
    unsubscribe?.();
    current.stop();
  };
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
