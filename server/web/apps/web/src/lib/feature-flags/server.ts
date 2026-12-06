import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS,
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
  type ClientFeatureFlagValues,
  type ClientFeatureFlagKey,
} from '@canopy/protocol/feature-flags';
import type { LDClient, LDContext } from '@launchdarkly/node-server-sdk';
import {
  SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS,
  SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  type ServerOnlyFeatureFlagKey,
  type ServerOnlyFeatureFlagValues,
} from './server-only';
import { staticFlagValue, staticLayerActive } from './overrides';
import { loggerFor } from '../logger';

type LaunchDarklyServerModule = typeof import('@launchdarkly/node-server-sdk');

interface LaunchDarklyServerState {
  client: LDClient | null;
  initPromise: Promise<LDClient | null> | null;
  sdkKey: string | null;
}

const logger = loggerFor('feature-flags');

declare global {
  var __canopyLaunchDarklyServerState: LaunchDarklyServerState | undefined;
}

function readLaunchDarklySdkKey(): string {
  return process.env.LAUNCHDARKLY_SDK_KEY?.trim() ?? '';
}

/** Whether this runtime evaluates flags through LaunchDarkly. */
export function isLaunchDarklyConfigured(): boolean {
  return readLaunchDarklySdkKey().length > 0;
}

function getLaunchDarklyDisabledDefaultValue<K extends ClientFeatureFlagKey>(
  key: K,
): ClientFeatureFlagValues[K] {
  return CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[key];
}

/**
 * A shared flag's value without LaunchDarkly: the static layer's value
 * (`./overrides`) when it sets one, else the protocol's disabled default.
 */
export function clientFlagUnconfiguredValue<K extends ClientFeatureFlagKey>(
  key: K,
): ClientFeatureFlagValues[K] {
  const fallback = getLaunchDarklyDisabledDefaultValue(key);
  const value = staticFlagValue(key);
  return isSamePrimitiveType(value, fallback) ? value : fallback;
}

/** {@link clientFlagUnconfiguredValue} for a server-only flag. */
export function serverOnlyFlagUnconfiguredValue(
  key: ServerOnlyFeatureFlagKey,
): ServerOnlyFeatureFlagValues[ServerOnlyFeatureFlagKey] {
  const fallback = SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[key];
  const value = staticFlagValue(key);
  return isSamePrimitiveType(value, fallback) ? value : fallback;
}

/**
 * What a server-only flag helper answers when its evaluation threw: the
 * LaunchDarkly-unavailable value with an SDK key, else the unconfigured value.
 */
export function serverOnlyFlagFailureValue(flag: {
  readonly key: ServerOnlyFeatureFlagKey;
  readonly launchDarklyEnabledUnavailableValue: boolean;
}): boolean {
  if (isLaunchDarklyConfigured())
    return flag.launchDarklyEnabledUnavailableValue;
  const value = serverOnlyFlagUnconfiguredValue(flag.key);
  return typeof value === 'boolean'
    ? value
    : flag.launchDarklyEnabledUnavailableValue;
}

function getLaunchDarklyEnabledUnavailableValue<K extends ClientFeatureFlagKey>(
  key: K,
): ClientFeatureFlagValues[K] {
  return CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key];
}

function warnFeatureFlag(message: string, details: unknown): void {
  logger.warn(message, { details });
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

function getState(): LaunchDarklyServerState {
  if (!globalThis.__canopyLaunchDarklyServerState) {
    globalThis.__canopyLaunchDarklyServerState = {
      client: null,
      initPromise: null,
      sdkKey: null,
    };
  }
  return globalThis.__canopyLaunchDarklyServerState;
}

async function getClient(): Promise<LDClient | null> {
  const sdkKey = readLaunchDarklySdkKey();
  if (!sdkKey) {
    return null;
  }

  const state = getState();
  if (state.sdkKey !== null && state.sdkKey !== sdkKey) {
    state.client = null;
    state.initPromise = null;
  }

  if (state.client && state.sdkKey === sdkKey) {
    return state.client;
  }

  if (state.initPromise && state.sdkKey === sdkKey) {
    return state.initPromise;
  }

  state.sdkKey = sdkKey;
  state.initPromise = (async (): Promise<LDClient | null> => {
    // Hoisted, so a client that failed to start is closed, not left running.
    let started: LDClient | null = null;
    try {
      const ld: LaunchDarklyServerModule =
        await import('@launchdarkly/node-server-sdk');
      const client = ld.init(sdkKey, {
        logger: ld.basicLogger({
          level: 'warn',
          destination: (line): void => {
            logger.warn(String(line));
          },
        }),
      });
      started = client;
      await client.waitForInitialization({ timeout: 5 });
      state.client = client;
      return client;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnFeatureFlag('LaunchDarkly server init failed', message);
      started?.close();
      state.client = null;
      state.initPromise = null;
      return null;
    }
  })();

  return state.initPromise;
}

/**
 * Kick off LaunchDarkly server-client initialization without waiting for it.
 *
 * The first flag evaluation in a process otherwise pays
 * `waitForInitialization({ timeout: 5 })` inline — up to five seconds added to
 * whichever request happens to arrive first (and, because the gate in
 * `cloudRoute` evaluates a flag on EVERY cloud request, that cost lands on a
 * user-visible path). Called from `src/instrumentation-node.ts` at server
 * start so the shared client is already warm by the first request; requests
 * still fall back exactly as before if initialization has not finished or
 * fails.
 *
 * Fire-and-forget by design: `getClient` resolves `null` on failure rather
 * than rejecting, no configuration (no SDK key) makes this a no-op, and test
 * environments never load the instrumentation entry, so nothing here can keep
 * a Jest worker alive or leak a live connection into a test.
 */
export function prewarmLaunchDarklyServerClient(): void {
  if (!readLaunchDarklySdkKey()) return;
  void getClient();
}

/**
 * Starts LaunchDarkly server-client initialization and waits for it, within
 * the client's own initialization timeout. A long-running worker calls this
 * before its first message so flags aren't judged against their defaults
 * while the client warms up (the Slack worker, CAN-7607). Never rejects; a
 * no-op without an SDK key.
 */
export async function readyLaunchDarklyServerClient(): Promise<void> {
  if (!readLaunchDarklySdkKey()) return;
  await getClient().catch(() => null);
}

/**
 * Close the shared LaunchDarkly server client and clear the cached state.
 * One-shot CLI entrypoints (e.g. scripts/memory-distill-dryrun.ts) call this
 * during cleanup so the SDK's streaming connection and timers cannot keep the
 * process alive after its work completes. Idempotent, and safe when
 * LaunchDarkly was never configured or never finished initializing.
 */
export async function closeLaunchDarklyServerClient(): Promise<void> {
  const state = globalThis.__canopyLaunchDarklyServerState;
  if (!state) return;
  // Wait for an in-flight init so a concurrently created client is not
  // orphaned; the init promise never rejects (failures resolve to null).
  const client = state.client ?? (await state.initPromise) ?? null;
  state.client = null;
  state.initPromise = null;
  state.sdkKey = null;
  client?.close();
}

/**
 * Calls `listener` with the key of each flag the shared streaming client
 * receives a change to, until the returned function is called. The SDK
 * announces flag definitions changing, never a value for any context. A
 * no-op when LaunchDarkly is unconfigured; null, attaching nothing, when its
 * client failed to start, so the caller may try again.
 */
export async function onLaunchDarklyServerFlagUpdate(
  listener: (key: string) => void,
): Promise<(() => void) | null> {
  if (!readLaunchDarklySdkKey()) return () => {};
  const client = await getClient();
  if (!client) return null;
  const update = (change: unknown): void => {
    const key: unknown = Reflect.get(Object(change), 'key');
    if (typeof key === 'string') listener(key);
  };
  client.on('update', update);
  return () => {
    client.off('update', update);
  };
}

export async function variation<K extends ClientFeatureFlagKey>(
  key: K,
  context: LDContext,
): Promise<ClientFeatureFlagValues[K]> {
  if (!readLaunchDarklySdkKey()) {
    return clientFlagUnconfiguredValue(key);
  }

  const client = await getClient();
  const fallbackValue = getLaunchDarklyEnabledUnavailableValue(key);
  if (!client) {
    return fallbackValue;
  }

  try {
    const value: unknown = await client.variation(key, context, fallbackValue);
    if (!isSamePrimitiveType(value, fallbackValue)) {
      return fallbackValue;
    }
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnFeatureFlag('LaunchDarkly variation failed', {
      key,
      error: message,
    });
    return fallbackValue;
  }
}

/**
 * Where a {@link variationWithSource} value came from.
 *
 * - `not_configured`: no LaunchDarkly SDK key in this runtime, and no static
 *   layer: the value is the protocol's disabled default.
 * - `configured`: no SDK key, and the static layer (`./overrides`: the
 *   self-host profile or `CANOPY_FLAGS_FILE`) is in effect. The operator
 *   chose every value, so it counts as initialized. Never emitted under
 *   `hosted` without a flags file.
 * - `live`: a new polling client fetched and evaluated the flag for this decision.
 * - `cached`: the presentation client evaluated its last fetched flag data.
 * - `unavailable`: LaunchDarkly is configured but the client failed to
 *   initialize, the evaluation errored, the flag does not exist, or the value
 *   had the wrong type.
 */
export type FeatureFlagValueSource =
  | 'not_configured'
  | 'configured'
  | 'live'
  | 'cached'
  | 'unavailable';

export interface FeatureFlagValueWithSource<T> {
  value: T;
  source: FeatureFlagValueSource;
}

/**
 * Money decisions use a new polling client: a streaming SDK can keep returning
 * cached OFF with a successful evaluation reason after its network disconnects.
 * Presentation may explicitly reuse the streaming client to retain its mode.
 */
export async function variationWithSource<K extends ClientFeatureFlagKey>(
  key: K,
  context: LDContext,
  options?: { allowCachedPresentation?: boolean },
): Promise<FeatureFlagValueWithSource<ClientFeatureFlagValues[K]>> {
  if (!readLaunchDarklySdkKey()) {
    return {
      value: clientFlagUnconfiguredValue(key),
      source: staticLayerActive() ? 'configured' : 'not_configured',
    };
  }

  const fallbackValue = getLaunchDarklyEnabledUnavailableValue(key);
  let client: LDClient | null = null;
  const fresh = options?.allowCachedPresentation !== true;
  try {
    if (fresh) {
      // An initialized SDK continues evaluating its feature store after a
      // disconnect. A new polling client must fetch its initial snapshot before
      // a money decision can call the result live. Never reuse this client for
      // the next decision; a cached OFF must not authorize money in an outage.
      const ld: LaunchDarklyServerModule =
        await import('@launchdarkly/node-server-sdk');
      client = ld.init(readLaunchDarklySdkKey(), {
        stream: false,
        sendEvents: false,
        logger: ld.basicLogger({
          level: 'warn',
          destination: (line): void => logger.warn(String(line)),
        }),
      });
      await client.waitForInitialization({ timeout: 5 });
    } else {
      client = await getClient();
    }
    if (!client) return { value: fallbackValue, source: 'unavailable' };
    const detail = await client.variationDetail(key, context, fallbackValue);
    const value: unknown = detail.value;
    if (
      detail.reason.kind === 'ERROR' ||
      !isSamePrimitiveType(value, fallbackValue)
    ) {
      return { value: fallbackValue, source: 'unavailable' };
    }
    return { value, source: fresh ? 'live' : 'cached' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnFeatureFlag('LaunchDarkly variation failed', {
      key,
      error: message,
    });
    return { value: fallbackValue, source: 'unavailable' };
  } finally {
    if (fresh) client?.close();
  }
}

/**
 * Evaluate a server-only feature flag. Server-only flags are registered in
 * `./server-only.ts` and intentionally never travel through the shared
 * client-visible registry in `@canopy/protocol/feature-flags`. Do not widen
 * `variation()` to accept server-only keys — keeping the registries separate
 * keeps the feature-flag boundary checks meaningful.
 */
export async function serverOnlyVariation(
  key: ServerOnlyFeatureFlagKey,
  context: LDContext,
  options?: { requireFresh?: boolean },
): Promise<ServerOnlyFeatureFlagValues[ServerOnlyFeatureFlagKey]> {
  if (!readLaunchDarklySdkKey()) {
    return serverOnlyFlagUnconfiguredValue(key);
  }

  const fallbackValue =
    SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key];
  let client: LDClient | null = null;
  try {
    if (options?.requireFresh) {
      // Money decisions cannot trust a streaming client's cached OFF after
      // disconnect. Fetch a snapshot for this decision, as variationWithSource does.
      const ld: LaunchDarklyServerModule =
        await import('@launchdarkly/node-server-sdk');
      client = ld.init(readLaunchDarklySdkKey(), {
        stream: false,
        sendEvents: false,
        logger: ld.basicLogger({
          level: 'warn',
          destination: (line): void => logger.warn(String(line)),
        }),
      });
      await client.waitForInitialization({ timeout: 5 });
      const detail = await client.variationDetail(key, context, fallbackValue);
      const value: unknown = detail.value;
      return detail.reason.kind !== 'ERROR' &&
        isSamePrimitiveType(value, fallbackValue)
        ? value
        : fallbackValue;
    }
    client = await getClient();
    if (!client) return fallbackValue;
    const value: unknown = await client.variation(key, context, fallbackValue);
    if (!isSamePrimitiveType(value, fallbackValue)) {
      return fallbackValue;
    }
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnFeatureFlag('LaunchDarkly server-only variation failed', {
      key,
      error: message,
    });
    return fallbackValue;
  } finally {
    if (options?.requireFresh) client?.close();
  }
}

/**
 * A server-only flag's value in one evaluation, with whether LaunchDarkly
 * actually evaluated it. `failed` is true when the value is only the
 * unavailable fallback: no client, an `ERROR` reason, a mistyped value or a
 * thrown error. Without an SDK key it answers the unconfigured default,
 * which is a real answer (`failed: false`).
 */
export async function serverOnlyVariationDetail(
  key: ServerOnlyFeatureFlagKey,
  context: LDContext,
): Promise<{
  readonly value: ServerOnlyFeatureFlagValues[ServerOnlyFeatureFlagKey];
  readonly failed: boolean;
}> {
  if (!readLaunchDarklySdkKey()) {
    return { value: serverOnlyFlagUnconfiguredValue(key), failed: false };
  }
  const fallbackValue =
    SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key];
  try {
    const client = await getClient();
    if (!client) return { value: fallbackValue, failed: true };
    const detail = await client.variationDetail(key, context, fallbackValue);
    const value: unknown = detail.value;
    return detail.reason.kind !== 'ERROR' &&
      isSamePrimitiveType(value, fallbackValue)
      ? { value, failed: false }
      : { value: fallbackValue, failed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnFeatureFlag('LaunchDarkly server-only variation failed', {
      key,
      error: message,
    });
    return { value: fallbackValue, failed: true };
  }
}

/**
 * Why `serverOnlyVariation` answers what it does, for diagnostics only: the
 * shared client's evaluation reason (`OFF`, `FALLTHROUGH`, `RULE_MATCH`,
 * `TARGET_MATCH`, `ERROR:<kind>`), or what stopped it reaching one. Each
 * call records one more evaluation event for the flag in LaunchDarkly.
 */
export async function serverOnlyVariationReason(
  key: ServerOnlyFeatureFlagKey,
  context: LDContext,
): Promise<string> {
  if (!readLaunchDarklySdkKey()) {
    return staticLayerActive() ? 'configured' : 'not_configured';
  }
  try {
    const client = await getClient();
    if (!client) return 'client_unavailable';
    const { reason } = await client.variationDetail(
      key,
      context,
      SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS[key],
    );
    return reason.kind === 'ERROR'
      ? `ERROR:${reason.errorKind ?? 'unknown'}`
      : reason.kind;
  } catch (error) {
    return `threw:${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function allSharedFeatureFlags(
  context: LDContext,
): Promise<ClientFeatureFlagValues> {
  const entries = Object.values(CLIENT_FEATURE_FLAGS);
  const values = await Promise.all(
    entries.map(({ key }) => variation(key, context)),
  );
  return Object.fromEntries(
    entries.map(({ key }, index) => [key, values[index]]),
  ) as ClientFeatureFlagValues;
}
