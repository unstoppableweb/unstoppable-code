import { createHash, randomUUID } from 'node:crypto';
import { isLabsExperimentAvailability } from '@canopy/protocol/experiments';
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
  getDefaultFeatureFlagSnapshot,
  getLocalOnlyClientFeatureFlagDefaults,
  isLabsExperimentFlagKey,
  type ClientFeatureFlagKey,
  type ClientFeatureFlagValues,
  type FeatureFlagSnapshot,
} from '@canopy/protocol/feature-flags';
import type {
  FeatureFlagDesktopState,
  FeatureFlagTargetingContext,
} from '@canopy/protocol/canopy-core';

type SnapshotListener = (snapshot: FeatureFlagSnapshot) => void;

const LAUNCHDARKLY_INIT_TIMEOUT_SECONDS = 5;

export const LAUNCHDARKLY_RETRY_DELAYS_MS: readonly number[] = [
  15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
];
const LAUNCHDARKLY_RETRY_JITTER_RATIO = 0.2;

export const LAUNCHDARKLY_RETRY_TRIGGER_MIN_INTERVAL_MS = 10_000;

export type FeatureFlagRetryTrigger = 'window_focus' | 'power_resume';

export type FeatureFlagRecoveryTrigger =
  | FeatureFlagRetryTrigger
  | 'backoff'
  | 'context_refresh';

export type FeatureFlagAppDiagnostic =
  | {
      version: 1;
      timestamp: string;
      kind: 'feature_flags_unavailable';
      error: string;
      retryAfterMs: number;
      featureFlagFailedAttempts: number;
      featureFlagValuesSource: 'unavailable_fallback' | 'last_live';
    }
  | {
      version: 1;
      timestamp: string;
      kind: 'feature_flags_recovered';
      featureFlagFailedAttempts: number;
      featureFlagOutageMs: number;
      featureFlagRecoveryTrigger: FeatureFlagRecoveryTrigger;
    };

export interface FeatureFlagLaunchDarklyClient {
  variation(key: string, fallback: unknown): unknown;
  on(event: 'change', listener: () => void): void;
  off(event: 'change', listener: () => void): void;
  waitForInitialization(timeoutSeconds: number): Promise<unknown>;
  identify(context: FeatureFlagTargetingContext): Promise<unknown>;
  close(): Promise<unknown>;
}

export interface FeatureFlagLaunchDarklyOptions {
  readonly localStoragePath: string;
  readonly baseUrl?: string;
  readonly streamUrl?: string;
  readonly eventsUrl?: string;
}

export type FeatureFlagLaunchDarklyStart = (
  clientSideId: string,
  context: FeatureFlagTargetingContext,
  options: FeatureFlagLaunchDarklyOptions,
) => FeatureFlagLaunchDarklyClient;

export interface FeatureFlagEvaluatorOptions {
  readonly localOnly: boolean;
  readonly selfHost: boolean;
  readonly startLaunchDarkly: FeatureFlagLaunchDarklyStart;
  readonly localStoragePath: string;
  readonly e2eOverride?: () => unknown;
  readonly e2eBaseUrl?: () => string | undefined;
  readonly random?: () => number;
  readonly diagnostic?: (record: FeatureFlagAppDiagnostic) => void;
  readonly warn?: (message: string) => void;
}

interface LaunchDarklyOutage {
  startedAt: number;
  failedAttempts: number;
}

interface Targeting {
  readonly publisherId: string;
  readonly version: number;
  readonly clientSideId: string;
  readonly context: FeatureFlagTargetingContext | null;
  readonly custodyAccountId?: string | null;
  readonly custodyGuest?: boolean;
}

export class FeatureFlagTargetingStaleError extends Error {
  constructor(
    readonly held: number,
    readonly offered: number,
  ) {
    super(
      `Targeting version ${String(offered)} is not newer than ${String(held)}.`,
    );
    this.name = 'FeatureFlagTargetingStaleError';
  }
}

const MAX_DIAGNOSTIC_ERROR_LENGTH = 300;
const MAX_STATE_ERROR_LENGTH = 1024;
const REGISTERED_CLIENT_FEATURE_FLAG_KEYS = new Set<string>(
  Object.values(CLIENT_FEATURE_FLAGS).map(({ key }) => key),
);

const ACCOUNT_TARGETING_PUBLISHER = 'core-daemon:account-targeting';

export const FEATURE_FLAG_TARGETING_REQUIRED_ERROR =
  'No targeting snapshot has been published to the feature flag evaluator.';

function nowIso(): string {
  return new Date().toISOString();
}

function sanitizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSamePrimitiveType<T>(value: unknown, defaultValue: T): value is T {
  switch (typeof defaultValue) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    default:
      return value === defaultValue;
  }
}

function isClientFeatureFlagKey(key: string): key is ClientFeatureFlagKey {
  return REGISTERED_CLIENT_FEATURE_FLAG_KEYS.has(key);
}

export function featureFlagContextIdentity(
  context: FeatureFlagTargetingContext,
): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, field]) => [key, stable(field)]),
      );
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(stable(context)))
    .digest('hex');
}

function buildReadySnapshot(
  client: FeatureFlagLaunchDarklyClient,
): FeatureFlagSnapshot {
  const values = {
    ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  };
  for (const { key } of Object.values(CLIENT_FEATURE_FLAGS)) {
    const fallback =
      CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key];
    const value: unknown = client.variation(key, fallback);
    Object.assign(values, {
      [key]: (
        isLabsExperimentFlagKey(key)
          ? isLabsExperimentAvailability(value)
          : isSamePrimitiveType(value, fallback)
      )
        ? value
        : fallback,
    });
  }
  return {
    values,
    status: 'ready',
    initialized: true,
    updatedAt: nowIso(),
    error: null,
  };
}

function buildLocalOnlySnapshot(): FeatureFlagSnapshot {
  return {
    ...getDefaultFeatureFlagSnapshot('not_configured'),
    values: getLocalOnlyClientFeatureFlagDefaults(),
    updatedAt: nowIso(),
  };
}

function buildE2eOverrideSnapshot(
  parsed: unknown,
  warn: (message: string) => void,
): FeatureFlagSnapshot | null {
  if (parsed === undefined || parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    warn('Ignoring invalid E2E feature flags: expected a JSON object');
    return null;
  }
  const values: ClientFeatureFlagValues = {
    ...CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  };
  for (const [key, value] of Object.entries(parsed)) {
    if (!isClientFeatureFlagKey(key)) {
      warn(`Ignoring unknown E2E feature flag override "${key}"`);
      continue;
    }
    const fallback =
      CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key];
    if (
      !(isLabsExperimentFlagKey(key)
        ? isLabsExperimentAvailability(value)
        : isSamePrimitiveType(value, fallback))
    ) {
      warn(
        `Ignoring E2E feature flag override "${key}": expected ${typeof fallback}`,
      );
      continue;
    }
    const validatedValue: unknown = value;
    Object.assign(values, { [key]: validatedValue });
  }
  return {
    values,
    status: 'ready',
    initialized: true,
    updatedAt: nowIso(),
    error: null,
  };
}

function buildErrorSnapshot(
  error: unknown,
  previousSnapshot: FeatureFlagSnapshot,
  preservePreviousValues: boolean,
): FeatureFlagSnapshot {
  const sanitizedError = sanitizeError(error);
  if (preservePreviousValues) {
    return {
      ...previousSnapshot,
      values: { ...previousSnapshot.values },
      status: 'error',
      error: sanitizedError,
      updatedAt: nowIso(),
    };
  }
  return {
    ...getDefaultFeatureFlagSnapshot(
      'error',
      sanitizedError,
      'launchdarkly_enabled_unavailable',
    ),
    updatedAt: nowIso(),
  };
}

function primitiveValues(
  values: Readonly<Record<string, unknown>>,
): Record<string, boolean | number | string> {
  const out: Record<string, boolean | number | string> = {};
  for (const [key, value] of Object.entries(values))
    if (
      typeof value === 'boolean' ||
      (typeof value === 'string' && value.length <= 256) ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      out[key] = value;
  return out;
}

export class FeatureFlagEvaluator {
  private snapshot: FeatureFlagSnapshot;
  private client: FeatureFlagLaunchDarklyClient | null = null;
  private clientInitialized = false;
  private disposed = false;
  private listeners = new Set<SnapshotListener>();
  private desktopListeners = new Set<() => void>();
  private refreshPromise: Promise<FeatureFlagSnapshot> | null = null;
  private changeListener: (() => void) | null = null;
  private hasLiveLaunchDarklyValues = false;
  private contextIdentity: string | null = null;
  private liveValues: Record<string, unknown> = {};
  private contextGeneration = 0;
  private restartIdentityChanges = 0;
  private targeting: Targeting = {
    publisherId: '',
    version: 0,
    clientSideId: '',
    context: null,
  };
  private readonly epoch = randomUUID();
  private revision = 0;
  private readonly random: () => number;
  private readonly warn: (message: string) => void;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAt: number | null = null;
  private retryPromise: Promise<FeatureFlagSnapshot> | null = null;
  private lastAttemptStartedAt = 0;
  private outage: LaunchDarklyOutage | null = null;

  constructor(private readonly options: FeatureFlagEvaluatorOptions) {
    this.random = options.random ?? Math.random;
    this.warn = options.warn ?? ((): void => undefined);
    this.snapshot = options.localOnly
      ? buildLocalOnlySnapshot()
      : options.selfHost
        ? getDefaultFeatureFlagSnapshot('not_configured')
        : getDefaultFeatureFlagSnapshot(
            'initializing',
            null,
            'launchdarkly_enabled_unavailable',
          );
  }

  getTargetingVersion(): number {
    return this.targeting.version;
  }

  publishTargeting(input: {
    publisherId: string;
    version: number;
    clientSideId: string;
    context: FeatureFlagTargetingContext;
    custodyAccountId?: string | null;
    custodyGuest?: boolean;
  }): number {
    if (
      input.publisherId === this.targeting.publisherId &&
      input.version <= this.targeting.version
    )
      throw new FeatureFlagTargetingStaleError(
        this.targeting.version,
        input.version,
      );
    const custodyChanged =
      input.custodyAccountId !== this.targeting.custodyAccountId ||
      input.custodyGuest !== this.targeting.custodyGuest;
    const clientSideId = this.options.selfHost ? '' : input.clientSideId.trim();
    if (
      this.targeting.version > 0 &&
      clientSideId !== this.targeting.clientSideId &&
      (input.publisherId === ACCOUNT_TARGETING_PUBLISHER) !==
        (this.targeting.publisherId === ACCOUNT_TARGETING_PUBLISHER)
    ) {
      this.invalidateContext();
      void this.closeClient();
    }
    this.targeting = {
      publisherId: input.publisherId,
      version: input.version,
      clientSideId,
      context: input.context,
      ...(input.custodyAccountId !== undefined && {
        custodyAccountId: input.custodyAccountId,
      }),
      ...(input.custodyGuest !== undefined && {
        custodyGuest: input.custodyGuest,
      }),
    };
    if (custodyChanged) this.notifyDesktop();
    this.reconcileTargeting();
    return this.targeting.version;
  }

  holdsPublishedTargeting(
    custodyAccountId: string | null,
    identified: boolean,
  ): boolean {
    const { publisherId, context, custodyAccountId: held } = this.targeting;
    return (
      publisherId !== ACCOUNT_TARGETING_PUBLISHER &&
      context !== null &&
      held === custodyAccountId &&
      (context.canopyUserIds !== undefined) === identified
    );
  }

  publishAccountTargeting(input: {
    clientSideId: string;
    context: FeatureFlagTargetingContext;
    custodyAccountId: string;
    custodyGuest?: boolean;
  }): void {
    if (this.disposed) return;
    const held = this.targeting;
    const owned = held.publisherId === ACCOUNT_TARGETING_PUBLISHER;
    if (
      owned &&
      held.context !== null &&
      featureFlagContextIdentity(held.context) ===
        featureFlagContextIdentity(input.context)
    )
      return;
    if (
      held.context !== null &&
      held.custodyAccountId !== input.custodyAccountId
    )
      this.invalidateContext();
    this.publishTargeting({
      publisherId: ACCOUNT_TARGETING_PUBLISHER,
      version: owned ? held.version + 1 : 1,
      ...input,
    });
    void this.refreshContext();
  }

  async clearTargeting(): Promise<void> {
    if (this.disposed || (this.targeting.context === null && !this.client))
      return;
    this.clearRetryTimer();
    this.outage = null;
    this.invalidateContext();
    await this.closeClient();
  }

  private reconcileTargeting(): void {
    const { context, clientSideId } = this.targeting;
    if (
      this.disposed ||
      this.options.localOnly ||
      !clientSideId ||
      context === null ||
      !this.client ||
      !this.clientInitialized ||
      this.retryPromise ||
      this.refreshPromise ||
      featureFlagContextIdentity(context) === this.contextIdentity
    )
      return;
    void this.refreshContext();
  }

  getNamedAccount(): { id: string | null; guest?: boolean } | null {
    const { custodyAccountId: id, custodyGuest: guest } = this.targeting;
    return id === undefined ? null : { id, guest };
  }

  getLabsState(): {
    contextIdentity: string | null;
    liveValues: Record<string, unknown>;
    custodyAccountId?: string | null;
  } {
    const { context, custodyAccountId } = this.targeting;
    return {
      contextIdentity: this.contextIdentity,
      liveValues: { ...this.liveValues },
      ...(context &&
        custodyAccountId !== undefined &&
        featureFlagContextIdentity(context) === this.contextIdentity && {
          custodyAccountId,
        }),
    };
  }

  getDesktopState(): FeatureFlagDesktopState {
    const snapshot = this.getSnapshot();
    return {
      epoch: this.epoch,
      revision: this.revision,
      values: primitiveValues(snapshot.values),
      status: snapshot.status,
      initialized: snapshot.initialized,
      error:
        snapshot.error === null
          ? null
          : snapshot.error.slice(0, MAX_STATE_ERROR_LENGTH),
      updatedAt: snapshot.updatedAt,
      liveValues: primitiveValues(this.liveValues),
      contextIdentity: this.contextIdentity,
      contextGeneration: this.getContextGeneration(),
      retryAt: this.retryAt,
    };
  }

  onDesktopStateChanged(listener: () => void): () => void {
    this.desktopListeners.add(listener);
    return () => {
      this.desktopListeners.delete(listener);
    };
  }

  private notifyDesktop(): void {
    for (const listener of Array.from(this.desktopListeners)) listener();
  }

  invalidateContext(): void {
    this.contextGeneration++;
    this.hasLiveLaunchDarklyValues = false;
    this.liveValues = {};
    this.contextIdentity = null;
    this.targeting = { ...this.targeting, context: null };
    if (this.options.localOnly) {
      this.setSnapshot(buildLocalOnlySnapshot());
      return;
    }
    if (this.targeting.version > 0 && !this.targeting.clientSideId) {
      const override = this.e2eOverride();
      this.liveValues = override ? { ...override.values } : {};
      this.setSnapshot(
        override ?? getDefaultFeatureFlagSnapshot('not_configured'),
      );
      return;
    }
    this.setSnapshot(
      getDefaultFeatureFlagSnapshot(
        'initializing',
        null,
        'launchdarkly_enabled_unavailable',
      ),
    );
  }

  async initialize(): Promise<FeatureFlagSnapshot> {
    if (this.retryPromise) {
      await this.retryPromise;
    }
    return this.startLaunchDarkly('context_refresh', false);
  }

  requestRetry(trigger: FeatureFlagRetryTrigger): void {
    if (this.disposed || !this.retryTimer || this.retryPromise) {
      return;
    }
    if (
      Date.now() - this.lastAttemptStartedAt <
      LAUNCHDARKLY_RETRY_TRIGGER_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.runBackgroundRetry(trigger);
  }

  private e2eOverride(): FeatureFlagSnapshot | null {
    const raw = this.options.e2eOverride?.();
    return raw === undefined ? null : buildE2eOverrideSnapshot(raw, this.warn);
  }

  private runBackgroundRetry(trigger: FeatureFlagRecoveryTrigger): void {
    this.clearRetryTimer();
    const retry = this.startLaunchDarkly(trigger, true).finally(() => {
      this.retryPromise = null;
      this.reconcileTargeting();
    });
    this.retryPromise = retry;
    void retry;
  }

  private async startLaunchDarkly(
    trigger: FeatureFlagRecoveryTrigger,
    background: boolean,
  ): Promise<FeatureFlagSnapshot> {
    if (this.disposed) return this.getSnapshot();
    this.clearRetryTimer();

    if (this.options.localOnly) {
      this.outage = null;
      await this.closeClient();
      this.hasLiveLaunchDarklyValues = false;
      this.liveValues = {};
      this.setSnapshot(buildLocalOnlySnapshot());
      return this.snapshot;
    }

    if (this.targeting.version === 0) {
      this.setSnapshot({
        ...getDefaultFeatureFlagSnapshot(
          'initializing',
          FEATURE_FLAG_TARGETING_REQUIRED_ERROR,
          'launchdarkly_enabled_unavailable',
        ),
        updatedAt: nowIso(),
      });
      return this.getSnapshot();
    }

    const { clientSideId } = this.targeting;
    if (!clientSideId) {
      this.outage = null;
      await this.closeClient();
      const e2eOverrideSnapshot = this.e2eOverride();
      if (e2eOverrideSnapshot) {
        this.hasLiveLaunchDarklyValues = false;
        this.liveValues = { ...e2eOverrideSnapshot.values };
        this.setSnapshot(e2eOverrideSnapshot);
        return this.snapshot;
      }
      this.hasLiveLaunchDarklyValues = false;
      this.setSnapshot({
        ...getDefaultFeatureFlagSnapshot('not_configured'),
        updatedAt: nowIso(),
      });
      return this.snapshot;
    }

    const context = this.targeting.context;
    if (context === null) {
      this.setSnapshot({
        ...getDefaultFeatureFlagSnapshot(
          'initializing',
          FEATURE_FLAG_TARGETING_REQUIRED_ERROR,
          'launchdarkly_enabled_unavailable',
        ),
        updatedAt: nowIso(),
      });
      return this.getSnapshot();
    }

    const generation = this.contextGeneration;
    const previousSnapshot = this.getSnapshot();
    this.lastAttemptStartedAt = Date.now();
    await this.closeClient();
    if (generation !== this.contextGeneration || this.disposed)
      return this.getSnapshot();
    if (!background) {
      this.setSnapshot({
        ...(this.hasLiveLaunchDarklyValues
          ? {
              ...previousSnapshot,
              status: 'initializing' as const,
              error: null,
            }
          : getDefaultFeatureFlagSnapshot(
              'initializing',
              null,
              'launchdarkly_enabled_unavailable',
            )),
        updatedAt: nowIso(),
      });
    }

    let startedClient: FeatureFlagLaunchDarklyClient | null = null;
    try {
      const identity = featureFlagContextIdentity(context);
      const contextChanged = this.contextIdentity !== identity;
      if (contextChanged) this.liveValues = {};
      if (contextChanged && this.contextIdentity !== null)
        this.restartIdentityChanges += 1;
      this.contextIdentity = identity;
      if (contextChanged) this.setSnapshot(this.getSnapshot());
      const e2eBaseUrl = this.options.e2eBaseUrl?.();
      const client = this.options.startLaunchDarkly(clientSideId, context, {
        localStoragePath: this.options.localStoragePath,
        ...(e2eBaseUrl
          ? {
              baseUrl: e2eBaseUrl,
              streamUrl: e2eBaseUrl,
              eventsUrl: e2eBaseUrl,
            }
          : {}),
      });
      startedClient = client;
      this.client = client;
      this.changeListener = (): void => {
        if (
          !this.disposed &&
          this.client === client &&
          generation === this.contextGeneration
        )
          this.setLiveSnapshot(client);
      };
      client.on('change', this.changeListener);
      await client.waitForInitialization(LAUNCHDARKLY_INIT_TIMEOUT_SECONDS);
      if (
        this.disposed ||
        generation !== this.contextGeneration ||
        this.client !== client
      ) {
        if (this.client === client) await this.closeClient();
        else await client.close().catch(() => undefined);
        return this.getSnapshot();
      }
      this.setLiveSnapshot(client);
      this.recordRecovery(trigger);
    } catch (error) {
      if (this.client === startedClient) await this.closeClient();
      else await startedClient?.close().catch(() => undefined);
      if (this.disposed || generation !== this.contextGeneration) {
        return this.getSnapshot();
      }
      const errorSnapshot = buildErrorSnapshot(
        error,
        previousSnapshot,
        this.hasLiveLaunchDarklyValues,
      );
      if (
        !background ||
        this.snapshot.status !== 'error' ||
        this.snapshot.error !== errorSnapshot.error
      ) {
        this.setSnapshot(errorSnapshot);
      }
      this.recordFailureAndScheduleRetry(errorSnapshot.error ?? 'unknown');
    }

    return this.getSnapshot();
  }

  private recordFailureAndScheduleRetry(error: string): void {
    const outage: LaunchDarklyOutage = this.outage ?? {
      startedAt: Date.now(),
      failedAttempts: 0,
    };
    outage.failedAttempts += 1;
    this.outage = outage;
    const scheduleIndex = Math.min(
      outage.failedAttempts - 1,
      LAUNCHDARKLY_RETRY_DELAYS_MS.length - 1,
    );
    const baseDelay = LAUNCHDARKLY_RETRY_DELAYS_MS[scheduleIndex] ?? 600_000;
    const jitter =
      (this.random() * 2 - 1) * LAUNCHDARKLY_RETRY_JITTER_RATIO * baseDelay;
    const delay = Math.round(baseDelay + jitter);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryAt = null;
      this.runBackgroundRetry('backoff');
    }, delay);
    this.retryTimer.unref?.();
    this.retryAt = Date.now() + delay;
    this.revision += 1;
    this.notifyDesktop();
    this.options.diagnostic?.({
      version: 1,
      timestamp: nowIso(),
      kind: 'feature_flags_unavailable',
      error: error.slice(0, MAX_DIAGNOSTIC_ERROR_LENGTH),
      retryAfterMs: delay,
      featureFlagFailedAttempts: outage.failedAttempts,
      featureFlagValuesSource: this.hasLiveLaunchDarklyValues
        ? 'last_live'
        : 'unavailable_fallback',
    });
  }

  private recordRecovery(trigger: FeatureFlagRecoveryTrigger): void {
    const outage = this.outage;
    this.outage = null;
    if (!outage) {
      return;
    }
    this.options.diagnostic?.({
      version: 1,
      timestamp: nowIso(),
      kind: 'feature_flags_recovered',
      featureFlagFailedAttempts: outage.failedAttempts,
      featureFlagOutageMs: Date.now() - outage.startedAt,
      featureFlagRecoveryTrigger: trigger,
    });
  }

  private clearRetryTimer(): void {
    this.retryAt = null;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  getSnapshot(): FeatureFlagSnapshot {
    return {
      ...this.snapshot,
      values: { ...this.snapshot.values },
    };
  }

  getContextGeneration(): number {
    return this.contextGeneration + this.restartIdentityChanges;
  }

  isEnabled(key: string): boolean {
    return (this.snapshot.values as Record<string, unknown>)[key] === true;
  }

  getLiveBooleanValue(key: string): boolean | undefined {
    const value = this.liveValues[key];
    return typeof value === 'boolean' ? value : undefined;
  }

  refreshContext(): Promise<FeatureFlagSnapshot> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async (): Promise<FeatureFlagSnapshot> => {
      for (;;) {
        const result = await this.refreshContextImpl();
        if (result) return result;
      }
    })().finally(() => {
      this.refreshPromise = null;
      this.reconcileTargeting();
    });
    return this.refreshPromise;
  }

  onSnapshotChanged(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.listeners.clear();
    this.desktopListeners.clear();
    this.clearRetryTimer();
    this.outage = null;
    await this.closeClient();
    this.hasLiveLaunchDarklyValues = false;
  }

  private async refreshContextImpl(): Promise<FeatureFlagSnapshot | null> {
    let generation = this.contextGeneration;
    const context = this.targeting.context;
    if (!this.client || !this.clientInitialized || context === null) {
      const snapshot = await this.initialize();
      return generation === this.contextGeneration ? snapshot : null;
    }

    const client = this.client;
    this.clearRetryTimer();
    try {
      const identity = featureFlagContextIdentity(context);
      if (identity !== this.contextIdentity) {
        this.contextGeneration++;
        generation = this.contextGeneration;
        this.liveValues = {};
        this.contextIdentity = identity;
        this.setSnapshot(this.getSnapshot());
      }
      await client.identify(context);
      if (generation !== this.contextGeneration) return null;
      if (this.changeListener) client.off('change', this.changeListener);
      this.changeListener = (): void => {
        if (
          !this.disposed &&
          generation === this.contextGeneration &&
          this.client === client
        )
          this.setLiveSnapshot(client);
      };
      client.on('change', this.changeListener);
      this.setLiveSnapshot(client);
      this.recordRecovery('context_refresh');
    } catch (error) {
      if (generation !== this.contextGeneration) return null;
      const snapshot = buildErrorSnapshot(
        error,
        this.snapshot,
        this.hasLiveLaunchDarklyValues,
      );
      this.setSnapshot(snapshot);
      this.recordFailureAndScheduleRetry(snapshot.error ?? 'unknown');
    }
    return this.getSnapshot();
  }

  private setLiveSnapshot(client: FeatureFlagLaunchDarklyClient): void {
    this.clientInitialized = true;
    this.hasLiveLaunchDarklyValues = true;
    this.liveValues = Object.fromEntries(
      Object.values(CLIENT_FEATURE_FLAGS).map(({ key }) => [
        key,
        client.variation(key, null),
      ]),
    );
    this.setSnapshot(buildReadySnapshot(client));
  }

  private async closeClient(): Promise<void> {
    const client = this.client;
    const changeListener = this.changeListener;
    this.client = null;
    this.clientInitialized = false;
    this.changeListener = null;
    if (!client) {
      return;
    }
    if (changeListener) {
      client.off('change', changeListener);
    }
    await client.close().catch(() => undefined);
  }

  private setSnapshot(snapshot: FeatureFlagSnapshot): void {
    this.revision += 1;
    this.snapshot = {
      ...snapshot,
      values: { ...snapshot.values },
    };
    for (const listener of Array.from(this.listeners)) {
      listener(this.getSnapshot());
    }
    this.notifyDesktop();
  }
}
