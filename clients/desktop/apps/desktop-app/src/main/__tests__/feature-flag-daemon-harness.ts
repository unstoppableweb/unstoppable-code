// CAN-9905 test support: core-daemon's feature flag evaluator in process,
// behind a real dispatcher with the daemon's handlers, and a daemon client
// for Electron main's route that calls that dispatcher as main's proven peer.
// Only the LaunchDarkly SDK is replaced.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  FeatureFlagEvaluator,
  createDaemonFeatureFlagHandlers,
  type FeatureFlagAppDiagnostic,
  type FeatureFlagLaunchDarklyClient,
  type FeatureFlagLaunchDarklyStart,
} from '@canopy/core-runtime/node/feature-flag';
import {
  CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  FEATURE_FLAG_GRANTS,
  type CanopyCallerDescriptor,
  type FeatureFlagTargetingContext,
} from '@canopy/protocol/canopy-core';
import type { FeatureFlagDaemonClient } from '../canopy-runtime/daemon-feature-flags-route';

export interface FakeLaunchDarkly {
  values: Record<string, unknown>;
  /** `fail`: initialization rejects with "LaunchDarkly unreachable". */
  start: 'ok' | 'fail';
  identify: 'ok' | 'fail';
  /** Overrides `start` with this error when set. */
  initError: Error | null;
  changeListeners: Set<() => void>;
  starts: number;
  contexts: FeatureFlagTargetingContext[];
  emitChange(): void;
  reset(): void;
  readonly startClient: FeatureFlagLaunchDarklyStart;
}

export function createFakeLaunchDarkly(): FakeLaunchDarkly {
  const ld: FakeLaunchDarkly = {
    values: {},
    start: 'ok',
    identify: 'ok',
    initError: null,
    changeListeners: new Set(),
    starts: 0,
    contexts: [],
    emitChange(): void {
      for (const listener of [...ld.changeListeners]) listener();
    },
    reset(): void {
      ld.values = {};
      ld.start = 'ok';
      ld.identify = 'ok';
      ld.initError = null;
      ld.changeListeners.clear();
      ld.starts = 0;
      ld.contexts = [];
    },
    startClient: (_clientSideId, context): FeatureFlagLaunchDarklyClient => {
      ld.contexts.push(context);
      return {
        variation: (key, fallback) =>
          key in ld.values ? ld.values[key] : fallback,
        on: (_event, listener) => {
          ld.changeListeners.add(listener);
        },
        off: (_event, listener) => {
          ld.changeListeners.delete(listener);
        },
        waitForInitialization: () => {
          ld.starts += 1;
          if (ld.initError) return Promise.reject(ld.initError);
          return ld.start === 'ok'
            ? Promise.resolve()
            : Promise.reject(new Error('LaunchDarkly unreachable'));
        },
        identify: (next) => {
          ld.contexts.push(next);
          return ld.identify === 'ok'
            ? Promise.resolve()
            : Promise.reject(new Error('LaunchDarkly identify failed'));
        },
        close: () => Promise.resolve(),
      };
    },
  };
  return ld;
}

/** Main's proven peer, as core-daemon's connectionCaller grants it. */
export const PEER_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-user',
  clientInstanceId: 'electron-main:feature-flags',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [FEATURE_FLAG_GRANTS.read, FEATURE_FLAG_GRANTS.desktop],
};

/** Any other daemon caller: the CLI, a same-user peer that is not the launcher. */
export const ORDINARY_CALLER: CanopyCallerDescriptor = {
  ...PEER_CALLER,
  clientInstanceId: 'cli',
  grants: [FEATURE_FLAG_GRANTS.read],
};

export const ANONYMOUS_CONTEXT: FeatureFlagTargetingContext = {
  kind: 'user',
  key: 'anonymous-install',
  anonymous: true,
  operatingSystem: 'linux',
  architecture: 'x64',
  appVersion: '0.0.0',
  canopyOrganizationIds: [],
  canopyTeamIds: [],
};

export interface FlagDaemon {
  readonly evaluator: FeatureFlagEvaluator;
  /** CAN-9905 Labs: serves `core.featureFlag.labs.*` from this module once set. */
  attachLabs(module: RuntimeModule): void;
  readonly dispatcher: FlagDaemonDispatcher;
  readonly diagnostics: FeatureFlagAppDiagnostic[];
  /** A daemon client calling the dispatcher as `caller`. */
  client(caller?: CanopyCallerDescriptor): FeatureFlagDaemonClient;
  /**
   * Publishes as one desktop process would: a strictly increasing version,
   * and the custody account the targeting was built for, when given.
   */
  publish(
    clientSideId: string,
    context?: FeatureFlagTargetingContext,
    custodyAccountId?: string | null,
  ): number;
  /** Drops every client connection, as a lost daemon connection does. */
  disconnect(): void;
  dispose(): Promise<void>;
}

export type FlagDaemonDispatcher = CanopyDispatcher<
  typeof CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  typeof CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  typeof CORE_FEATURE_FLAG_STREAM_DEFINITIONS
>;

function createFlagDispatcher(
  evaluator: FeatureFlagEvaluator,
): FlagDaemonDispatcher {
  const handlers = createDaemonFeatureFlagHandlers(evaluator);
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
      instructions: CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
      streams: CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
    },
    handlers,
  });
}

export function createFlagDaemon(
  ld: FakeLaunchDarkly,
  options: {
    localOnly?: boolean;
    selfHost?: boolean;
    random?: () => number;
  } = {},
): FlagDaemon {
  const diagnostics: FeatureFlagAppDiagnostic[] = [];
  const evaluator = new FeatureFlagEvaluator({
    localOnly: options.localOnly === true,
    selfHost: options.selfHost === true,
    startLaunchDarkly: ld.startClient,
    localStoragePath: join(
      mkdtempSync(join(tmpdir(), 'ff-daemon-')),
      'launchdarkly',
    ),
    ...(options.random !== undefined && { random: options.random }),
    diagnostic: (record): void => {
      diagnostics.push(record);
    },
  });
  const dispatcher = createFlagDispatcher(evaluator);
  let version = 0;
  let connection = new AbortController();
  let labs: {
    module: RuntimeModule;
    dispatcher: ReturnType<typeof createCanopyDispatcher>;
  } | null = null;
  const route = (name: string): FlagDaemonDispatcher =>
    (labs && name.startsWith('core.featureFlag.labs.')
      ? labs.dispatcher
      : dispatcher) as FlagDaemonDispatcher;
  return {
    evaluator,
    attachLabs: (module): void => {
      labs = {
        module,
        dispatcher: createCanopyDispatcher({
          profile: 'core',
          definitions: module.definitions,
          handlers: module.handlers,
        } as never),
      };
    },
    dispatcher,
    diagnostics,
    client: (caller = PEER_CALLER): FeatureFlagDaemonClient => {
      const signal = connection.signal;
      const grants = new Set<string>(caller.grants);
      const client = {
        signal,
        // As core-daemon's manifest: only what this caller's grants admit.
        manifest: {
          has: (kind: string, name: string): boolean => {
            const served = labs?.module.definitions;
            const definitions: Record<
              string,
              { requiredGrants: readonly string[] }
            > =
              kind === 'operations'
                ? {
                    ...CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
                    ...CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
                    ...served?.queries,
                    ...served?.instructions,
                  }
                : kind === 'streams'
                  ? {
                      ...CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
                      ...served?.streams,
                    }
                  : {};
            const definition = definitions[name];
            return (
              definition !== undefined &&
              definition.requiredGrants.every((grant) => grants.has(grant))
            );
          },
        },
        query: (name: string, params: unknown): Promise<unknown> =>
          route(name).query(name as never, params as never, { caller }),
        instruction: (
          name: string,
          params: unknown,
          options?: { metadata?: { deadlineAt?: string } },
        ): Promise<unknown> => {
          const reply = route(name).instruction(
            name as never,
            params as never,
            { caller },
          );
          const deadlineAt = options?.metadata?.deadlineAt;
          if (deadlineAt === undefined) return reply;
          // As core-client: the deadline settles the call, reply or not.
          return new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error('The request deadline passed.')),
              Math.max(0, Date.parse(deadlineAt) - Date.now()),
            );
            reply.then(resolve, reject).finally(() => clearTimeout(timer));
          });
        },
        openStream: (name: string, params: unknown): Promise<unknown> =>
          route(name).openStream(name as never, params as never, { caller }),
      };
      return client as unknown as FeatureFlagDaemonClient;
    },
    publish: (clientSideId, context = ANONYMOUS_CONTEXT, custodyAccountId) => {
      version += 1;
      return evaluator.publishTargeting({
        publisherId: 'harness',
        version,
        clientSideId,
        context,
        ...(custodyAccountId !== undefined && { custodyAccountId }),
      });
    },
    disconnect: () => {
      connection.abort();
      connection = new AbortController();
    },
    dispose: () => evaluator.dispose(),
  };
}
