import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { initialize as initializeLaunchDarkly } from 'launchdarkly-node-client-sdk';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  FeatureFlagEvaluator,
  createDaemonFeatureFlagHandlers,
  type FeatureFlagAppDiagnostic,
  type FeatureFlagLaunchDarklyClient,
  type FeatureFlagLaunchDarklyStart,
} from '@canopy/core-runtime/node/feature-flag';
import {
  CORE_FEATURE_FLAG_CUSTODY_GUEST_REVISION,
  CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  FEATURE_FLAG_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DaemonEgressPolicy } from './egress-policy';
import {
  startDaemonAccountTargeting,
  type DaemonAccountTargeting,
  type DaemonAccountTargetingOptions,
} from './feature-flag-account-targeting';

declare const __CANOPY_E2E__: boolean | undefined;

export const DAEMON_FEATURE_FLAG_READ_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [FEATURE_FLAG_GRANTS.read];

export const DAEMON_FEATURE_FLAG_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [FEATURE_FLAG_GRANTS.desktop];

const E2E_FEATURE_FLAGS_ENV = 'CANOPY_E2E_CLIENT_FEATURE_FLAGS';
const E2E_LAUNCHDARKLY_BASE_URL_ENV = 'CANOPY_E2E_LAUNCHDARKLY_BASE_URL';

function readE2eOverride(warn: (message: string) => void): unknown {
  if (typeof __CANOPY_E2E__ === 'undefined' || !__CANOPY_E2E__)
    return undefined;
  const raw = process.env[E2E_FEATURE_FLAGS_ENV]?.trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    warn(
      `Ignoring invalid ${E2E_FEATURE_FLAGS_ENV}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function readE2eBaseUrl(): string | undefined {
  if (typeof __CANOPY_E2E__ === 'undefined' || !__CANOPY_E2E__)
    return undefined;
  return process.env[E2E_LAUNCHDARKLY_BASE_URL_ENV]?.trim() || undefined;
}

function stderrLine(message: string): void {
  process.stderr.write(`[feature-flags] ${message}\n`);
}

export const startBundledLaunchDarkly: FeatureFlagLaunchDarklyStart = (
  clientSideId,
  context,
  options,
): FeatureFlagLaunchDarklyClient => {
  mkdirSync(options.localStoragePath, { recursive: true, mode: 0o700 });
  const client = initializeLaunchDarkly(clientSideId, context, {
    logger: {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (...args: unknown[]): void =>
        stderrLine(`LaunchDarkly warning: ${args.map(String).join(' ')}`),
      error: (...args: unknown[]): void =>
        stderrLine(`LaunchDarkly error: ${args.map(String).join(' ')}`),
    },
    localStoragePath: options.localStoragePath,
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(options.streamUrl !== undefined && { streamUrl: options.streamUrl }),
    ...(options.eventsUrl !== undefined && { eventsUrl: options.eventsUrl }),
  });
  return {
    variation: (key, fallback) => client.variation(key, fallback) as unknown,
    on: (event, listener) => client.on(event, listener),
    off: (event, listener) => client.off(event, listener),
    waitForInitialization: (timeout) => client.waitForInitialization(timeout),
    identify: (next) => client.identify(next),
    close: () => client.close(),
  };
};

export interface DaemonFeatureFlagModuleOptions {
  readonly dataRoot: string;
  readonly egress: Pick<DaemonEgressPolicy, 'profile'>;
  readonly startLaunchDarkly?: FeatureFlagLaunchDarklyStart;
  readonly random?: () => number;
  readonly diagnostic?: (record: FeatureFlagAppDiagnostic) => void;
}

export interface DaemonFeatureFlagModule {
  readonly module: RuntimeModule;
  readonly evaluator: FeatureFlagEvaluator;
  readonly startAccountTargeting: (
    options: Omit<
      DaemonAccountTargetingOptions,
      'evaluator' | 'desktopAttached'
    >,
  ) => void;
}

export function createDaemonFeatureFlagModule(
  options: DaemonFeatureFlagModuleOptions,
): DaemonFeatureFlagModule {
  const evaluator = new FeatureFlagEvaluator({
    localOnly: options.egress.profile === 'local-only',
    selfHost: options.egress.profile === 'self-host',
    startLaunchDarkly: options.startLaunchDarkly ?? startBundledLaunchDarkly,
    localStoragePath: join(options.dataRoot, 'feature-flags', 'launchdarkly'),
    e2eOverride: (): unknown => readE2eOverride(stderrLine),
    e2eBaseUrl: readE2eBaseUrl,
    ...(options.random !== undefined && { random: options.random }),
    diagnostic:
      options.diagnostic ??
      ((record): void => stderrLine(JSON.stringify(record))),
    warn: stderrLine,
  });
  let desktopAttached = false;
  let accountTargeting: DaemonAccountTargeting | undefined;
  const handlers = createDaemonFeatureFlagHandlers(evaluator, (attached) => {
    desktopAttached = attached;
    accountTargeting?.desktopPresence(attached);
  });
  const module = defineRuntimeModule({
    name: 'core.featureFlag',
    plane: 'core',
    schemaRevisions: {
      'core.featureFlag.targeting.publish':
        CORE_FEATURE_FLAG_CUSTODY_GUEST_REVISION,
    },
    definitions: {
      queries: CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
      instructions: CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
      streams: CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
    },
    handlers,
    services: [
      {
        name: 'core.featureFlag.evaluator',
        plane: 'core',
        stop: {
          3: (): Promise<void> => {
            accountTargeting?.stop();
            return evaluator.dispose();
          },
        },
      },
    ],
  });
  return {
    module,
    evaluator,
    startAccountTargeting: (targeting): void => {
      if (
        accountTargeting ||
        evaluator.isDisposed() ||
        options.egress.profile !== 'default' ||
        !targeting.clientSideId.trim()
      )
        return;
      accountTargeting = startDaemonAccountTargeting({
        ...targeting,
        evaluator,
        desktopAttached,
      });
    },
  };
}
