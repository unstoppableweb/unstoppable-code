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

export function isLaunchDarklyConfigured(): boolean {
  return readLaunchDarklySdkKey().length > 0;
}

function getLaunchDarklyDisabledDefaultValue<K extends ClientFeatureFlagKey>(
  key: K,
): ClientFeatureFlagValues[K] {
  return CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[key];
}

export function clientFlagUnconfiguredValue<K extends ClientFeatureFlagKey>(
  key: K,
): ClientFeatureFlagValues[K] {
  const fallback = getLaunchDarklyDisabledDefaultValue(key);
  const value = staticFlagValue(key);
  return isSamePrimitiveType(value, fallback) ? value : fallback;
}

export function serverOnlyFlagUnconfiguredValue(
  key: ServerOnlyFeatureFlagKey,
): ServerOnlyFeatureFlagValues[ServerOnlyFeatureFlagKey] {
  const fallback = SERVER_ONLY_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[key];
  const value = staticFlagValue(key);
  return isSamePrimitiveType(value, fallback) ? value : fallback;
}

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

export function prewarmLaunchDarklyServerClient(): void {
  if (!readLaunchDarklySdkKey()) return;
  void getClient();
}

export async function readyLaunchDarklyServerClient(): Promise<void> {
  if (!readLaunchDarklySdkKey()) return;
  await getClient().catch(() => null);
}

export async function closeLaunchDarklyServerClient(): Promise<void> {
  const state = globalThis.__canopyLaunchDarklyServerState;
  if (!state) return;
  const client = state.client ?? (await state.initPromise) ?? null;
  state.client = null;
  state.initPromise = null;
  state.sdkKey = null;
  client?.close();
}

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
