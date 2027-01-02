import { randomUUID } from 'node:crypto';
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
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

type SnapshotListener = (snapshot: FeatureFlagSnapshot) => void;

export type FeatureFlagRetryTrigger = 'window_focus' | 'power_resume';

export interface FeatureFlagServiceOptions {
  transport?: FeatureFlagDaemonTransport;
}

const RETRY_PROBE_MIN_INTERVAL_MS = 10_000;

const BACKOFF_PROBE_LEAD_MS = 5_000;

const SERVICE_UNAVAILABLE = 'The feature flag service is unavailable.';

const RESUBSCRIBE_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 5_000, 15_000, 30_000,
];

function readBundledLaunchDarklyDesktopClientSideId(): string {
  return typeof __CANOPY_LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID__ !== 'undefined'
    ? (__CANOPY_LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID__?.trim() ?? '')
    : '';
}

const LAUNCHDARKLY_DEV_OFF = 'off';

export function readLaunchDarklyDesktopClientSideId(
  isPackaged: boolean,
): string {
  if (isSelfHostBuild()) {
    return '';
  }
  const bundledValue = readBundledLaunchDarklyDesktopClientSideId();
  if (isPackaged || bundledValue) {
    return bundledValue;
  }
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

const PROTECTIONS_WHILE_AWAITING = {
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key]: true,
  [CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key]: true,
  [CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key]: true,
};

const STREAM_LOST = new Error("The feature flag service's stream ended.");

function unprobedContext(): FeatureFlagTargetingContext {
  return {
    kind: 'user',
    key: 'flags-not-evaluated',
    anonymous: true,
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
  private snapshot: FeatureFlagSnapshot = initialSnapshot();
  private contextIdentity: string | null = null;
  private liveValues: Record<string, unknown> = {};
  private contextGeneration = 0;
  private invalidations = 0;
  private invalidationPending = false;
  private invalidating: Promise<void> | null = null;
  private degraded = false;
  private hasDaemonState = false;
  private awaitingAnswer = false;
  private daemonEpoch: string | null = null;
  private daemonRevision = -1;
  private daemonGeneration = 0;
  private generationFloor = 0;
  private listeners = new Set<SnapshotListener>();
  private refreshPromise: Promise<FeatureFlagSnapshot> | null = null;
  private disposed = false;
  private readonly publisherId = randomUUID();
  private targetingVersion = 0;
  private unsubscribe: (() => void) | null = null;
  private subscribing: Promise<void> | null = null;
  private subscription: object | null = null;
  private resubscribeTimer: ReturnType<typeof setTimeout> | null = null;
  private resubscribeAttempts = 0;
  private republishNeeded = false;
  private refreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshRetryAttempts = 0;
  private retryAt: number | null = null;
  private backoffProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRetryProbeAt = Number.NEGATIVE_INFINITY;
  private publishQueue: Promise<unknown> = Promise.resolve();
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

  invalidateContext(): void {
    this.contextGeneration++;
    this.invalidations++;
    this.invalidationPending = true;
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
    void this.confirmInvalidation().catch(() => this.scheduleRefreshRetry());
  }

  private confirmInvalidation(): Promise<void> {
    if (!this.invalidationPending) return Promise.resolve();
    this.invalidating ??= (async (): Promise<void> => {
      try {
        while (this.invalidationPending && !this.disposed) {
          const sent = this.invalidations;
          const state = await this.transport().refresh('invalidate');
          if (sent !== this.invalidations) continue;
          this.applyState(state, 'confirmation');
          this.invalidationPending = false;
          fenceDaemonFeatureFlagRelay(false);
        }
      } finally {
        this.invalidating = null;
      }
    })();
    return this.invalidating;
  }

  async initialize(): Promise<FeatureFlagSnapshot> {
    this.disposed = false;
    await this.refreshContext();
    await this.ensureSubscribed();
    return this.getSnapshot();
  }

  assumeUnavailable(): void {
    if (this.disposed || this.hasDaemonState) return;
    this.applyFailure(new Error('The feature flag service has not answered.'));
    if (isLocalOnlyBuild() || this.snapshot.status !== 'error') return;
    this.awaitingAnswer = true;
    this.setSnapshot(this.snapshot);
  }

  requestRetry(trigger: FeatureFlagRetryTrigger): void {
    if (this.disposed) return;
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

  private probeAndPublish(
    stillWanted: () => boolean = () => true,
  ): Promise<boolean> {
    const run = this.publishQueue.then(async (): Promise<boolean> => {
      const invalidations = this.invalidations;
      const clientSideId = readLaunchDarklyDesktopClientSideId(
        electronApp.isPackaged === true,
      );
      const { context, custodyAccountId, custodyGuest } =
        isLocalOnlyBuild() || !clientSideId
          ? {
              context: unprobedContext(),
              custodyAccountId: undefined,
              custodyGuest: undefined,
            }
          : await buildDesktopFeatureFlagTargeting();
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
        ...(custodyAccountId !== undefined && { custodyAccountId }),
        ...(custodyGuest !== undefined && { custodyGuest }),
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

  getContextGeneration(): number {
    return this.contextGeneration;
  }

  isEnabled(key: CoreFeatureFlagKey): boolean {
    return this.snapshot.values[key] === true;
  }

  getLiveBooleanValue(key: CoreFeatureFlagKey): boolean | undefined {
    const value = this.liveValues[key];
    return typeof value === 'boolean' ? value : undefined;
  }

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
    if (this.hasDaemonState) await this.subscribing?.catch(() => undefined);
    this.subscription = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async refreshContextImpl(): Promise<FeatureFlagSnapshot> {
    for (;;) {
      if (this.disposed) return this.getSnapshot();
      const invalidations = this.invalidations;
      this.republishNeeded = false;
      try {
        await this.confirmInvalidation();
        if (!(await this.probeAndPublish())) continue;
        this.applyState(await this.transport().refresh('refresh'));
        if (invalidations !== this.invalidations || this.republishNeeded)
          continue;
        this.clearRefreshRetry();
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

  private applyFailure(error: unknown): void {
    this.awaitingAnswer = false;
    if (
      !this.hasDaemonState &&
      !isLocalOnlyBuild() &&
      !readLaunchDarklyDesktopClientSideId(electronApp.isPackaged === true)
    ) {
      if (this.snapshot.status !== 'not_configured')
        this.setSnapshot(getDefaultFeatureFlagSnapshot('not_configured'));
      return;
    }
    logMainProcessWarn(
      `[feature-flags] The feature flag service is unavailable: ${sanitizeError(error)}`,
    );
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
      this.generationFloor = 0;
      restarted = this.daemonEpoch !== null;
    }
    if (state.contextGeneration < this.generationFloor) return;
    if (source === 'confirmation')
      this.generationFloor = state.contextGeneration;
    this.degraded = false;
    this.daemonEpoch = state.epoch;
    this.daemonRevision = state.revision;
    this.daemonGeneration = state.contextGeneration;
    this.hasDaemonState = true;
    this.awaitingAnswer = false;
    const labsChanged =
      this.contextIdentity !== state.contextIdentity ||
      !sameValues(this.liveValues, state.liveValues);
    this.liveValues = { ...state.liveValues };
    this.contextIdentity = state.contextIdentity;
    this.contextGeneration = Math.max(
      this.contextGeneration,
      state.contextGeneration,
    );
    const next: FeatureFlagSnapshot = {
      values: {
        ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
        ...state.values,
      },
      status: state.status,
      initialized: state.initialized,
      updatedAt: state.updatedAt,
      error: state.error,
    };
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
          ended = true;
          if (this.subscription !== token) return;
          this.subscription = null;
          this.unsubscribe = null;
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
      values: {
        ...snapshot.values,
        ...(this.awaitingAnswer && PROTECTIONS_WHILE_AWAITING),
      },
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
