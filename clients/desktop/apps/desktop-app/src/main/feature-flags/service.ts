import { randomUUID } from 'node:crypto';
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  getDefaultFeatureFlagSnapshot,
  getLocalOnlyClientFeatureFlagDefaults,
  type ClientFeatureFlagValues,
  type CoreFeatureFlagKey,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';
import type {
  FeatureFlagDesktopState,
  FeatureFlagTargetingContext,
} from '@canopy/protocol/canopy-core';
import { app as electronApp } from 'electron';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { buildDesktopFeatureFlagTargeting } from './context';
import { isLocalOnlyBuild, isSelfHostBuild } from '../local-only/profile';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  createDaemonFeatureFlagTransport,
  fenceDaemonFeatureFlagRelay,
  resetDaemonFeatureFlagSessions,
  type FeatureFlagDaemonTransport,
} from '../canopy-runtime/daemon-feature-flags-route';

/*
 * Electron main's read-only mirror of core-daemon's feature flag evaluator
 * (CAN-9905, Ruling 15:58 OQ3). The daemon holds the LaunchDarkly client and
 * every value; main holds no SDK, no evaluator and no file. Main keeps the
 * synchronous reads its gates use (`isEnabled`, `getLiveBooleanValue`, Labs
 * availability) over the last state the daemon streamed, publishes the
 * targeting facts its account probes find (interim, Ruling 19:45 Dec 11 R2:
 * no token or credential), and forwards refreshes and early retries. With no
 * daemon state yet it serves the same defaults main served before its first
 * LaunchDarkly answer; an unreachable daemon is an error snapshot, never an
 * in-process evaluation.
 */

type SnapshotListener = (snapshot: FeatureFlagSnapshot) => void;

/** Early-retry signals installed by `recovery-triggers.ts`. */
export type FeatureFlagRetryTrigger = 'window_focus' | 'power_resume';

export interface FeatureFlagServiceOptions {
  /** Tests replace core-daemon. */
  transport?: FeatureFlagDaemonTransport;
}

/**
 * A focus or resume retry probes this desktop's targeting again at most this
 * often (the daemon's own trigger throttle, LAUNCHDARKLY_RETRY_TRIGGER_MIN_
 * INTERVAL_MS, mirrored here: main imports no evaluator module).
 */
const RETRY_PROBE_MIN_INTERVAL_MS = 10_000;

/** A backoff attempt's targeting is probed this long before it starts. */
const BACKOFF_PROBE_LEAD_MS = 5_000;

/** What renderers see while the daemon is unreachable; detail goes to the log. */
const SERVICE_UNAVAILABLE = 'The feature flag service is unavailable.';

/** Re-subscription delays after the daemon's events stream ends. */
const RESUBSCRIBE_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 5_000, 15_000, 30_000,
];

function readBundledLaunchDarklyDesktopClientSideId(): string {
  return typeof __CANOPY_LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID__ !== 'undefined'
    ? (__CANOPY_LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID__?.trim() ?? '')
    : '';
}

/** Env sentinel that disables LaunchDarkly in unpackaged dev. */
const LAUNCHDARKLY_DEV_OFF = 'off';

/**
 * The LaunchDarkly client-side ID this build targets, published to the
 * daemon with the targeting facts. Client-side IDs are public by design.
 */
export function readLaunchDarklyDesktopClientSideId(
  isPackaged: boolean,
): string {
  // Self-host chokepoint: no LaunchDarkly, whatever is bundled or in the
  // environment. The daemon refuses one on a self-host build too.
  if (isSelfHostBuild()) {
    return '';
  }
  const bundledValue = readBundledLaunchDarklyDesktopClientSideId();
  if (isPackaged || bundledValue) {
    return bundledValue;
  }
  // Runtime environment fallback is only for unpackaged local development.
  const envValue = process.env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID?.trim();
  if (envValue === LAUNCHDARKLY_DEV_OFF) {
    return '';
  }
  return envValue ?? '';
}

function nowIso(): string {
  return new Date().toISOString();
}

function sanitizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const STREAM_LOST = new Error("The feature flag service's stream ended.");

/**
 * The context a build without LaunchDarkly publishes: nothing is evaluated,
 * so no account is probed for it.
 */
function unprobedContext(): FeatureFlagTargetingContext {
  return {
    kind: 'user',
    key: 'flags-not-evaluated',
    anonymous: true,
    // PlatformServices owns the host OS read; nothing is evaluated here, so an
    // unsupported host is only labelled.
    operatingSystem: hostOperatingSystem() ?? 'unsupported',
    architecture: process.arch,
    appVersion: '0.0.0',
    canopyOrganizationIds: [],
    canopyTeamIds: [],
  };
}

function sameValues(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  const keys = Object.keys(b);
  return (
    keys.length === Object.keys(a).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(a, key) && a[key] === b[key],
    )
  );
}

function sameSnapshot(a: FeatureFlagSnapshot, b: FeatureFlagSnapshot): boolean {
  return (
    a.status === b.status &&
    a.initialized === b.initialized &&
    a.updatedAt === b.updatedAt &&
    a.error === b.error &&
    sameValues(a.values, b.values)
  );
}

/** Before any daemon state: what main served before its first answer. */
function initialSnapshot(): FeatureFlagSnapshot {
  return isLocalOnlyBuild()
    ? {
        ...getDefaultFeatureFlagSnapshot('not_configured'),
        values: getLocalOnlyClientFeatureFlagDefaults(),
        updatedAt: nowIso(),
      }
    : getDefaultFeatureFlagSnapshot();
}

export class FeatureFlagService {
  // A local-only build serves its defaults from the first read, before the
  // daemon answers, so hosted flags are never briefly on.
  private snapshot: FeatureFlagSnapshot = initialSnapshot();
  private contextIdentity: string | null = null;
  private liveValues: Record<string, unknown> = {};
  private contextGeneration = 0;
  /**
   * Main's own account invalidations: the only fence for a probe or publish
   * in flight. The daemon's generation also moves when a refresh changes the
   * targeting identity, which is no account change (Run 1 F1).
   */
  private invalidations = 0;
  /** An invalidation the daemon has not confirmed yet (Run 1 F4). */
  private invalidationPending = false;
  private invalidating: Promise<void> | null = null;
  /**
   * The daemon stopped answering: its next state, even at the revision
   * already applied, is authoritative again (Run 1 F3).
   */
  private degraded = false;
  private hasDaemonState = false;
  /** The newest daemon state applied: stream events and replies can cross. */
  private daemonEpoch: string | null = null;
  private daemonRevision = -1;
  private daemonGeneration = 0;
  /**
   * After an invalidation, a state from the previous context (a generation
   * below this) is never applied again, even if it arrives late.
   */
  private generationFloor = 0;
  private listeners = new Set<SnapshotListener>();
  private refreshPromise: Promise<FeatureFlagSnapshot> | null = null;
  private disposed = false;
  private readonly publisherId = randomUUID();
  private targetingVersion = 0;
  private unsubscribe: (() => void) | null = null;
  private subscribing: Promise<void> | null = null;
  /** The open subscription; a stream that ended carries a stale token. */
  private subscription: object | null = null;
  private resubscribeTimer: ReturnType<typeof setTimeout> | null = null;
  private resubscribeAttempts = 0;
  /** A restarted daemon holds no targeting: publish again. */
  private republishNeeded = false;
  private refreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshRetryAttempts = 0;
  /** The daemon's pending backoff attempt, and main's probe timer for it. */
  private retryAt: number | null = null;
  private backoffProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRetryProbeAt = Number.NEGATIVE_INFINITY;
  /** Probes and publishes run one at a time, so versions land in order. */
  private publishQueue: Promise<unknown> = Promise.resolve();
  /** Focus and resume retries reach the daemon in the order they came. */
  private retryQueue: Promise<void> = Promise.resolve();
  private transportOverride: FeatureFlagDaemonTransport | null;
  private defaultTransport: FeatureFlagDaemonTransport | null = null;

  constructor(options: FeatureFlagServiceOptions = {}) {
    this.transportOverride = options.transport ?? null;
  }

  private transport(): FeatureFlagDaemonTransport {
    return (
      this.transportOverride ??
      (this.defaultTransport ??= createDaemonFeatureFlagTransport())
    );
  }

  getLabsAvailabilityState(): {
    snapshot: FeatureFlagSnapshot;
    contextIdentity: string | null;
    liveValues: Readonly<Record<string, unknown>>;
  } {
    return {
      snapshot: this.getSnapshot(),
      contextIdentity: this.contextIdentity,
      liveValues: { ...this.liveValues },
    };
  }

  /**
   * Drops the current account's targeting before another account's cached
   * state is published (account switch): the mirror resets at once, and the
   * daemon drops the old context until the next one is published.
   */
  invalidateContext(): void {
    this.contextGeneration++;
    this.invalidations++;
    this.invalidationPending = true;
    // Run 4: main's relay to its other clients is fenced with the mirror.
    if (!this.disposed) fenceDaemonFeatureFlagRelay(true);
    this.liveValues = {};
    this.contextIdentity = null;
    const floor = this.daemonGeneration + 1;
    this.generationFloor = floor;
    if (isLocalOnlyBuild()) {
      this.setSnapshot(initialSnapshot());
    } else if (
      !readLaunchDarklyDesktopClientSideId(electronApp.isPackaged === true)
    ) {
      // Unconfigured defaults have no targeting context: an account switch
      // must not turn them into outage fallbacks.
      this.setSnapshot({
        ...this.snapshot,
        values: { ...this.snapshot.values },
      });
    } else {
      this.setSnapshot(
        getDefaultFeatureFlagSnapshot(
          'initializing',
          null,
          'launchdarkly_enabled_unavailable',
        ),
      );
    }
    if (this.disposed) return;
    // Until the daemon confirms, the floor stays and its states from the
    // previous account are dropped; the refresh retry sends it again.
    void this.confirmInvalidation().catch(() => this.scheduleRefreshRetry());
  }

  /** Sends the pending invalidation until the daemon confirms the newest one. */
  private confirmInvalidation(): Promise<void> {
    if (!this.invalidationPending) return Promise.resolve();
    this.invalidating ??= (async (): Promise<void> => {
      try {
        while (this.invalidationPending && !this.disposed) {
          const sent = this.invalidations;
          const state = await this.transport().refresh('invalidate');
          // Only the reply to the newest invalidation confirms it; an older
          // one's is sent again (Run 2 F4).
          if (sent !== this.invalidations) continue;
          this.applyState(state, 'confirmation');
          // Only here: no other state lifts the fence (Run 3 F4), the
          // relay's included (Run 4).
          this.invalidationPending = false;
          fenceDaemonFeatureFlagRelay(false);
        }
      } finally {
        this.invalidating = null;
      }
    })();
    return this.invalidating;
  }

  /**
   * Evaluates with this desktop's targeting, then opens the daemon's state
   * stream: published first, so the stream never opens on a daemon still
   * waiting for targeting.
   */
  async initialize(): Promise<FeatureFlagSnapshot> {
    this.disposed = false;
    await this.refreshContext();
    await this.ensureSubscribed();
    return this.getSnapshot();
  }

  /**
   * Asks the daemon for an early retry of a failed LaunchDarkly start
   * (window focus, power resume); the daemon throttles it.
   */
  requestRetry(trigger: FeatureFlagRetryTrigger): void {
    if (this.disposed) return;
    // With an attempt pending, the retry runs on this desktop's facts as of
    // now, as the in-process evaluator probed them on every start (Run 1
    // F5); a burst of focus events probes once.
    const run = this.retryQueue.then(async () => {
      if (this.disposed) return;
      if (
        this.retryAt !== null &&
        Date.now() - this.lastRetryProbeAt >= RETRY_PROBE_MIN_INTERVAL_MS
      )
        await this.republishTargeting();
      await this.transport().requestRetry(trigger);
    });
    this.retryQueue = run.catch(() => undefined);
  }

  /**
   * Probes and publishes this desktop's targeting for the daemon's next
   * attempt. A refresh in flight publishes fresh facts itself, and a pending
   * invalidation publishes nothing until the daemon confirms it.
   */
  private async republishTargeting(): Promise<void> {
    if (this.disposed || this.invalidationPending) return;
    this.lastRetryProbeAt = Date.now();
    if (this.refreshPromise) {
      await this.refreshPromise;
      return;
    }
    await this.probeAndPublish(() => this.refreshPromise === null).catch(
      () => undefined,
    );
  }

  /**
   * One probe and publish, queued behind any other. False when an account
   * invalidation (or `stillWanted`) moved under it: nothing stale stands.
   */
  private probeAndPublish(
    stillWanted: () => boolean = () => true,
  ): Promise<boolean> {
    const run = this.publishQueue.then(async (): Promise<boolean> => {
      const invalidations = this.invalidations;
      const clientSideId = readLaunchDarklyDesktopClientSideId(
        electronApp.isPackaged === true,
      );
      // Without LaunchDarkly nothing is evaluated: no account is probed.
      const { context, custodyAccountId } =
        isLocalOnlyBuild() || !clientSideId
          ? { context: unprobedContext(), custodyAccountId: undefined }
          : await buildDesktopFeatureFlagTargeting();
      // Nothing is published until the daemon confirms the newest
      // invalidation (Run 2 F4): the refresh loop confirms, then probes again.
      if (
        this.disposed ||
        invalidations !== this.invalidations ||
        this.invalidationPending ||
        !stillWanted()
      )
        return false;
      this.targetingVersion += 1;
      await this.transport().publishTargeting({
        publisherId: this.publisherId,
        version: this.targetingVersion,
        clientSideId,
        context,
        // Labs on the daemon offers live values only to this account.
        ...(custodyAccountId !== undefined && { custodyAccountId }),
      });
      return invalidations === this.invalidations;
    });
    this.publishQueue = run.catch(() => undefined);
    return run;
  }

  getSnapshot(): FeatureFlagSnapshot {
    return {
      ...this.snapshot,
      values: { ...this.snapshot.values },
    };
  }

  /**
   * Bumps with every targeting context change; identifies no account. The
   * daemon's count, plus main's own invalidations before it answers.
   */
  getContextGeneration(): number {
    return this.contextGeneration;
  }

  isEnabled(key: CoreFeatureFlagKey): boolean {
    return this.snapshot.values[key] === true;
  }

  /** A missing or invalid evaluation is distinct from a live boolean false. */
  getLiveBooleanValue(key: CoreFeatureFlagKey): boolean | undefined {
    const value = this.liveValues[key];
    return typeof value === 'boolean' ? value : undefined;
  }

  /**
   * Publishes this desktop's current targeting facts and has the daemon
   * evaluate with them. Concurrent calls share one refresh.
   */
  refreshContext(): Promise<FeatureFlagSnapshot> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshContextImpl().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  onSnapshotChanged(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    if (this.resubscribeTimer) clearTimeout(this.resubscribeTimer);
    this.resubscribeTimer = null;
    if (this.refreshRetryTimer) clearTimeout(this.refreshRetryTimer);
    this.refreshRetryTimer = null;
    if (this.backoffProbeTimer) clearTimeout(this.backoffProbeTimer);
    this.backoffProbeTimer = null;
    await this.subscribing?.catch(() => undefined);
    this.subscription = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * One refresh, repeated while the account changes under it: a probe or
   * publish that started for the previous account never stands, as on
   * develop, where a refresh retried when the context generation moved.
   */
  private async refreshContextImpl(): Promise<FeatureFlagSnapshot> {
    for (;;) {
      if (this.disposed) return this.getSnapshot();
      const invalidations = this.invalidations;
      this.republishNeeded = false;
      try {
        // The previous account is dropped before the next one is published.
        await this.confirmInvalidation();
        if (!(await this.probeAndPublish())) continue;
        this.applyState(await this.transport().refresh('refresh'));
        if (invalidations !== this.invalidations || this.republishNeeded)
          continue;
        this.clearRefreshRetry();
        // A stream lost while the daemon was away reopens with it.
        void this.ensureSubscribed();
      } catch (error) {
        if (invalidations !== this.invalidations) continue;
        this.applyFailure(error);
        this.scheduleRefreshRetry();
      }
      return this.getSnapshot();
    }
  }

  private clearRefreshRetry(): void {
    this.refreshRetryAttempts = 0;
    if (this.refreshRetryTimer) clearTimeout(this.refreshRetryTimer);
    this.refreshRetryTimer = null;
  }

  /** A failed publish or refresh is retried with backoff until one lands. */
  private scheduleRefreshRetry(): void {
    if (this.disposed || this.refreshRetryTimer) return;
    const delay =
      RESUBSCRIBE_DELAYS_MS[
        Math.min(this.refreshRetryAttempts, RESUBSCRIBE_DELAYS_MS.length - 1)
      ] ?? 30_000;
    this.refreshRetryAttempts += 1;
    this.refreshRetryTimer = setTimeout(() => {
      this.refreshRetryTimer = null;
      void this.refreshContext();
    }, delay);
    this.refreshRetryTimer.unref?.();
  }

  /** The daemon is unreachable: an error snapshot, never main's own values. */
  private applyFailure(error: unknown): void {
    // A build without LaunchDarkly has nothing to evaluate: its static
    // LaunchDarkly-disabled defaults stand until the daemon answers.
    if (
      !this.hasDaemonState &&
      !isLocalOnlyBuild() &&
      !readLaunchDarklyDesktopClientSideId(electronApp.isPackaged === true)
    ) {
      if (this.snapshot.status !== 'not_configured')
        this.setSnapshot(getDefaultFeatureFlagSnapshot('not_configured'));
      return;
    }
    // Renderers read this snapshot: detail stays in main's log.
    logMainProcessWarn(
      `[feature-flags] The feature flag service is unavailable: ${sanitizeError(error)}`,
    );
    // The last state is no longer live: the next one the daemon sends, at
    // any revision, replaces it.
    if (this.hasDaemonState) this.degraded = true;
    this.setRetryAt(null);
    const values: ClientFeatureFlagValues = isLocalOnlyBuild()
      ? getLocalOnlyClientFeatureFlagDefaults()
      : this.hasDaemonState
        ? { ...this.snapshot.values }
        : { ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS };
    this.setSnapshot({
      values,
      status: 'error',
      initialized: this.snapshot.initialized,
      updatedAt: nowIso(),
      error: SERVICE_UNAVAILABLE,
    });
  }

  /**
   * Applies a daemon state, newest first. `confirmation` is the daemon's
   * reply to the newest invalidation: until it arrives, no state is applied,
   * since one sent before the daemon dropped the previous account can carry
   * a newer generation (a late refresh for that account) and would restore
   * it (Run 2 F4). That holds for a daemon main has no state from yet too,
   * as during initial synchronization: a first state, or one from another
   * daemon epoch, may still be the previous account's (Run 3 F4).
   */
  private applyState(
    state: FeatureFlagDesktopState,
    source: 'state' | 'confirmation' = 'state',
  ): void {
    if (this.disposed) return;
    if (this.invalidationPending && source !== 'confirmation') return;
    let restarted = false;
    if (state.epoch === this.daemonEpoch) {
      if (
        state.revision < this.daemonRevision ||
        (state.revision === this.daemonRevision && !this.degraded)
      )
        return;
    } else {
      // A restarted daemon: its sequence starts over, and it holds no
      // targeting until this desktop publishes again. Only its reply to the
      // newest invalidation lifts a pending fence (above).
      this.generationFloor = 0;
      restarted = this.daemonEpoch !== null;
    }
    if (state.contextGeneration < this.generationFloor) return;
    // Everything the daemon held before it dropped the previous account has
    // a lower generation than its confirmation: never applied again.
    if (source === 'confirmation')
      this.generationFloor = state.contextGeneration;
    this.degraded = false;
    this.daemonEpoch = state.epoch;
    this.daemonRevision = state.revision;
    this.daemonGeneration = state.contextGeneration;
    this.hasDaemonState = true;
    // Labs reads these beside the snapshot: a change to them alone, as an
    // identity-only update during an outage, still notifies (Run 2 F6).
    const labsChanged =
      this.contextIdentity !== state.contextIdentity ||
      !sameValues(this.liveValues, state.liveValues);
    this.liveValues = { ...state.liveValues };
    this.contextIdentity = state.contextIdentity;
    // Never behind main's own invalidations.
    this.contextGeneration = Math.max(
      this.contextGeneration,
      state.contextGeneration,
    );
    const next: FeatureFlagSnapshot = {
      // The daemon serves every registered flag; a value it could not send
      // keeps its unavailable fallback.
      values: {
        ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
        ...state.values,
      },
      status: state.status,
      initialized: state.initialized,
      updatedAt: state.updatedAt,
      error: state.error,
    };
    // A backoff step changes only retryAt: windows and Labs see nothing new.
    if (labsChanged || !sameSnapshot(this.snapshot, next))
      this.setSnapshot(next);
    this.setRetryAt(state.retryAt);
    if (restarted) {
      this.republishNeeded = true;
      if (!this.refreshPromise) void this.refreshContext();
    }
  }

  private ensureSubscribed(): Promise<void> {
    if (this.disposed || this.subscription) return Promise.resolve();
    if (this.subscribing) return this.subscribing;
    const token = {};
    this.subscription = token;
    let ended = false;
    this.subscribing = this.transport()
      .subscribe(
        (state) => this.applyState(state),
        () => {
          // Possibly before subscribe resolves (an end already buffered).
          ended = true;
          if (this.subscription !== token) return;
          this.subscription = null;
          this.unsubscribe = null;
          // No live evaluator behind the mirror until a stream reopens.
          if (!this.disposed && this.hasDaemonState)
            this.applyFailure(STREAM_LOST);
          this.scheduleResubscribe();
        },
      )
      .then((unsubscribe) => {
        if (this.disposed || ended || this.subscription !== token) {
          unsubscribe();
          return;
        }
        this.resubscribeAttempts = 0;
        this.unsubscribe = unsubscribe;
      })
      .catch((error: unknown) => {
        if (this.subscription === token) this.subscription = null;
        if (!this.disposed && this.hasDaemonState) this.applyFailure(error);
        this.scheduleResubscribe();
      })
      .finally(() => {
        this.subscribing = null;
      });
    return this.subscribing;
  }

  private scheduleResubscribe(): void {
    if (this.disposed || this.resubscribeTimer) return;
    const delay =
      RESUBSCRIBE_DELAYS_MS[
        Math.min(this.resubscribeAttempts, RESUBSCRIBE_DELAYS_MS.length - 1)
      ] ?? 30_000;
    this.resubscribeAttempts += 1;
    this.resubscribeTimer = setTimeout(() => {
      this.resubscribeTimer = null;
      void this.ensureSubscribed();
    }, delay);
    this.resubscribeTimer.unref?.();
  }

  /**
   * Follows the daemon's pending backoff attempt: this desktop's targeting
   * is probed and published just before it starts (Run 1 F5).
   */
  private setRetryAt(retryAt: number | null): void {
    if (retryAt === this.retryAt) return;
    this.retryAt = retryAt;
    if (this.backoffProbeTimer) clearTimeout(this.backoffProbeTimer);
    this.backoffProbeTimer = null;
    if (retryAt === null || this.disposed) return;
    this.backoffProbeTimer = setTimeout(
      () => {
        this.backoffProbeTimer = null;
        void this.republishTargeting();
      },
      Math.max(0, retryAt - BACKOFF_PROBE_LEAD_MS - Date.now()),
    );
    this.backoffProbeTimer.unref?.();
  }

  private setSnapshot(snapshot: FeatureFlagSnapshot): void {
    this.snapshot = {
      ...snapshot,
      values: { ...snapshot.values },
    };
    for (const listener of Array.from(this.listeners)) {
      listener(this.getSnapshot());
    }
  }
}

let singleton: FeatureFlagService | null = null;

export function getFeatureFlagService(): FeatureFlagService {
  if (!singleton) {
    singleton = new FeatureFlagService();
  }
  return singleton;
}

export async function initializeFeatureFlagService(): Promise<FeatureFlagSnapshot> {
  return getFeatureFlagService().initialize();
}

export async function disposeFeatureFlagService(): Promise<void> {
  if (!singleton) {
    return;
  }
  const service = singleton;
  singleton = null;
  await service.dispose();
  resetDaemonFeatureFlagSessions();
}
