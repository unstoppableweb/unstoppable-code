import type { z } from 'zod';
import {
  CanopyClientError,
  createCanopyEventSubscription,
  type CanopyClientInstructionOptions,
  type CanopyEventDelivery,
  type CanopyEventsConnection,
  type CanopyRuntimeIdentity,
} from '@canopy/core-client';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_EVENT_FAMILY,
  CORE_CONFIG_INVALIDATED_EVENT,
  CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT,
  CoreConfigCommittedPayloadSchema,
  CoreConfigInvalidatedPayloadSchema,
  isConfigDocumentWritesHeld,
  type ConfigDocumentGetParamsSchema,
  type ConfigDocumentGetResult,
  type ConfigDocumentOwnerUpdateParams,
  type ConfigDocumentUpdateParams,
  type ConfigDocumentUpdateResult,
  type ConfigLoadErrorAcknowledgeParamsSchema,
  type ConfigLoadErrorAcknowledgeResultSchema,
  type ConfigNotificationOfferMigrateParams,
  type ConfigNotificationOfferMigrateResult,
} from '@canopy/protocol/canopy-core/core';
import type {
  PreferencesDocumentEvent,
  PreferencesDocumentRoute,
} from './preferences-daemon-client';

export const DAEMON_PREFERENCES_UNAVAILABLE_CODE =
  'core.config.daemonUnavailable';

export const DAEMON_PREFERENCES_ANOTHER_BUILD_CODE =
  'core.config.daemonAnotherBuild';

export const DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE =
  'core.config.ownerUnavailable';

export const DAEMON_PREFERENCES_DEFERRED_CODE = 'core.config.daemonDeferred';

export const DAEMON_PREFERENCES_RECONNECTING_CODE =
  'core.config.daemonReconnecting';

const REACHED_REFUSAL_CODES: ReadonlySet<string> = new Set([
  DAEMON_PREFERENCES_RECONNECTING_CODE,
  DAEMON_PREFERENCES_ANOTHER_BUILD_CODE,
  DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE,
  DAEMON_PREFERENCES_DEFERRED_CODE,
]);

export function isReachedDaemonPreferencesRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return false;
  const { code } = error.payload;
  return code !== undefined && REACHED_REFUSAL_CODES.has(code);
}

export const DAEMON_PREFERENCES_EVENTS_RECHECK_MS = 250;
const MAX_ATTACHES_PER_CONNECTION = 3;

type ConfigDocumentGetParams = z.input<typeof ConfigDocumentGetParamsSchema>;
type ConfigLoadErrorAcknowledgeParams = z.input<
  typeof ConfigLoadErrorAcknowledgeParamsSchema
>;
type ConfigLoadErrorAcknowledgeResult = z.output<
  typeof ConfigLoadErrorAcknowledgeResultSchema
>;

interface DocumentCalls {
  query(
    name: 'core.config.document.get',
    params: ConfigDocumentGetParams,
  ): Promise<ConfigDocumentGetResult>;
  instruction(
    name: 'core.config.document.update',
    params: ConfigDocumentUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentUpdateResult>;
  instruction(
    name: 'core.config.document.migrateNotificationOffer',
    params: ConfigNotificationOfferMigrateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigNotificationOfferMigrateResult>;
}
export type PreferencesDocumentSessionClient = DocumentCalls &
  CanopyEventsConnection;

export interface PreferencesDocumentOwnerClient {
  instruction(
    name: 'core.config.document.ownerUpdate',
    params: ConfigDocumentOwnerUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentGetResult>;
  instruction(
    name: 'core.config.loadError.acknowledge',
    params: ConfigLoadErrorAcknowledgeParams,
  ): Promise<ConfigLoadErrorAcknowledgeResult>;
}

export interface DaemonPreferencesRouteOptions {
  readonly clientInstanceId: string;
  readonly ownerClientInstanceId: string;
  readonly client: () => PreferencesDocumentSessionClient | null;
  readonly waitingForAnotherBuild?: () => boolean;
  readonly isReconnecting?: () => boolean;
  readonly ownerClient: () => Promise<PreferencesDocumentOwnerClient>;
  readonly onReconnect: (listener: () => void) => () => void;
  readonly isAnotherBuild?: (identity: CanopyRuntimeIdentity) => boolean;
  readonly log: { warn(message: string, error?: unknown): void };
}

export interface DaemonPreferencesRoute extends PreferencesDocumentRoute {
  close(): Promise<void>;
}

function unavailable(
  message: string,
  code:
    | typeof DAEMON_PREFERENCES_UNAVAILABLE_CODE
    | typeof DAEMON_PREFERENCES_ANOTHER_BUILD_CODE
    | typeof DAEMON_PREFERENCES_RECONNECTING_CODE
    | typeof DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE = DAEMON_PREFERENCES_UNAVAILABLE_CODE,
): CanopyClientError {
  return new CanopyClientError({
    kind: 'unavailable',
    code,
    message,
    retry: { kind: 'same_request' },
  });
}

function anotherBuildUnavailable(): CanopyClientError {
  return unavailable(
    "The background service is another version of this app and can't save preferences yet.",
    DAEMON_PREFERENCES_ANOTHER_BUILD_CODE,
  );
}

function anotherBuildRefusal(
  client: PreferencesDocumentSessionClient,
  error: unknown,
  isAnotherBuild: DaemonPreferencesRouteOptions['isAnotherBuild'],
): CanopyClientError | null {
  if (!(error instanceof CanopyClientError)) return null;
  const { kind } = error.payload;
  if (kind !== 'capability_unavailable' && kind !== 'permission_denied')
    return null;
  if (isAnotherBuild?.(client.identity) !== true) return null;
  return anotherBuildUnavailable();
}

function definiteRefusal(
  error: unknown,
  code:
    | typeof DAEMON_PREFERENCES_DEFERRED_CODE
    | typeof DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE,
): CanopyClientError | null {
  if (!(error instanceof CanopyClientError)) return null;
  const { payload } = error;
  const definite =
    isConfigDocumentWritesHeld(payload) ||
    (payload.kind === 'unavailable' && payload.retry.kind === 'same_request');
  if (!definite) return null;
  return new CanopyClientError({
    ...payload,
    code,
    retry: { kind: 'same_request' },
  });
}

function deferredByDaemon(
  client: PreferencesDocumentSessionClient,
  error: unknown,
): CanopyClientError | null {
  if (client.signal.aborted) return null;
  return definiteRefusal(error, DAEMON_PREFERENCES_DEFERRED_CODE);
}

const usageDataPolicyInvalidationListeners = new Set<() => void>();
type UsageDataPolicyInvalidationStreamState = 'available' | 'unavailable';
const unavailableUsageDataPolicyInvalidationRoutes = new Set<symbol>();
const usageDataPolicyInvalidationStreamStateListeners = new Set<
  (state: UsageDataPolicyInvalidationStreamState) => void
>();

function notifyUsageDataPolicyInvalidated(): void {
  for (const listener of Array.from(usageDataPolicyInvalidationListeners)) {
    try {
      listener();
    } catch {}
  }
}

function notifyUsageDataPolicyInvalidationStreamState(
  state: UsageDataPolicyInvalidationStreamState,
): void {
  for (const listener of Array.from(
    usageDataPolicyInvalidationStreamStateListeners,
  )) {
    try {
      listener(state);
    } catch {}
  }
}

function markUsageDataPolicyInvalidationStreamUnavailable(
  routeToken: symbol,
): void {
  const wasAvailable = unavailableUsageDataPolicyInvalidationRoutes.size === 0;
  unavailableUsageDataPolicyInvalidationRoutes.add(routeToken);
  if (wasAvailable) {
    notifyUsageDataPolicyInvalidationStreamState('unavailable');
  }
}

function markUsageDataPolicyInvalidationStreamAvailable(
  routeToken: symbol,
): void {
  if (!unavailableUsageDataPolicyInvalidationRoutes.delete(routeToken)) return;
  if (unavailableUsageDataPolicyInvalidationRoutes.size === 0) {
    notifyUsageDataPolicyInvalidationStreamState('available');
  }
}

function clearUsageDataPolicyInvalidationStreamStateOnClose(
  routeToken: symbol,
): void {
  unavailableUsageDataPolicyInvalidationRoutes.delete(routeToken);
}

export function subscribeDaemonUsageDataPolicyInvalidated(
  listener: () => void,
): () => void {
  usageDataPolicyInvalidationListeners.add(listener);
  return (): void => {
    usageDataPolicyInvalidationListeners.delete(listener);
  };
}

export function isDaemonUsageDataPolicyInvalidationStreamUnavailable(): boolean {
  return unavailableUsageDataPolicyInvalidationRoutes.size > 0;
}

export function subscribeDaemonUsageDataPolicyInvalidationStreamState(
  listener: (state: UsageDataPolicyInvalidationStreamState) => void,
): () => void {
  usageDataPolicyInvalidationStreamStateListeners.add(listener);
  return (): void => {
    usageDataPolicyInvalidationStreamStateListeners.delete(listener);
  };
}

function toDocumentEvent(
  delivery: CanopyEventDelivery,
): PreferencesDocumentEvent | null {
  if (delivery.kind === 'gap') return { name: 'resync' };
  const { event } = delivery;
  if (event.name === CORE_CONFIG_COMMITTED_EVENT) {
    const payload = CoreConfigCommittedPayloadSchema.safeParse(event.payload);
    return payload.success
      ? { name: CORE_CONFIG_COMMITTED_EVENT, payload: payload.data }
      : { name: 'resync' };
  }
  if (event.name === CORE_CONFIG_INVALIDATED_EVENT) {
    const payload = CoreConfigInvalidatedPayloadSchema.safeParse(event.payload);
    return payload.success
      ? { name: CORE_CONFIG_INVALIDATED_EVENT, payload: payload.data }
      : { name: 'resync' };
  }
  return null;
}

export function createDaemonPreferencesRoute(
  options: DaemonPreferencesRouteOptions,
): DaemonPreferencesRoute {
  const { log } = options;
  const routeToken = Symbol('daemon-preferences-route');
  let listener: ((event: PreferencesDocumentEvent) => void) | null = null;
  let closed = false;
  let resyncOnOpen = false;
  let attached: PreferencesDocumentSessionClient | null = null;
  let attaching = false;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  const attachFailures = new WeakMap<
    PreferencesDocumentSessionClient,
    number
  >();
  const watched = new WeakSet<AbortSignal>();
  const watchedSessionSignals = new WeakSet<AbortSignal>();

  const emit = (event: PreferencesDocumentEvent): void => {
    try {
      listener?.(event);
    } catch (error) {
      log.warn('A preferences event could not be handled.', error);
    }
  };

  const subscription = createCanopyEventSubscription({
    families: [CORE_CONFIG_EVENT_FAMILY],
    snapshot: () => {
      resyncOnOpen = true;
      if (!closed && listener !== null) {
        markUsageDataPolicyInvalidationStreamUnavailable(routeToken);
      }
      return Promise.resolve(null);
    },
    handle: (delivery) => {
      if (
        delivery.kind === 'gap' ||
        delivery.event.name === CORE_CONFIG_USAGE_DATA_POLICY_CHANGED_EVENT
      ) {
        notifyUsageDataPolicyInvalidated();
      }
      const event = toDocumentEvent(delivery);
      if (event !== null) emit(event);
      return Promise.resolve();
    },
  });

  const isLive = (client: PreferencesDocumentSessionClient): boolean => {
    const { authorityId } = client.identity;
    if (authorityId === null) return false;
    const state = subscription.state(authorityId);
    return state === 'open' || state === 'rehydrating';
  };

  const isStreamOpen = (client: PreferencesDocumentSessionClient): boolean => {
    const { authorityId } = client.identity;
    if (authorityId === null) return false;
    return subscription.state(authorityId) === 'open';
  };

  function scheduleRecheck(): void {
    if (closed || listener === null || recheck !== undefined) return;
    recheck = setTimeout(() => {
      recheck = undefined;
      ensureStream();
    }, DAEMON_PREFERENCES_EVENTS_RECHECK_MS);
    recheck.unref?.();
  }

  function handleStreamSessionStopped(
    client: PreferencesDocumentSessionClient,
  ): void {
    if (closed || listener === null || client !== attached) return;
    if (isStreamOpen(client)) return;
    markUsageDataPolicyInvalidationStreamUnavailable(routeToken);
    if (options.client() !== client) {
      ensureStream();
      return;
    }
    if (!client.signal.aborted) {
      scheduleRecheck();
    }
  }

  function observeStreamClient(
    client: PreferencesDocumentSessionClient,
  ): CanopyEventsConnection {
    return {
      identity: client.identity,
      manifest: client.manifest,
      signal: client.signal,
      instruction: (name, params, callOptions) =>
        client.instruction(name, params, callOptions),
      openStream: (name, params, streamOptions) => {
        const streamSignal = streamOptions?.signal;
        if (streamSignal && !watchedSessionSignals.has(streamSignal)) {
          watchedSessionSignals.add(streamSignal);
          if (streamSignal.aborted) {
            handleStreamSessionStopped(client);
          } else {
            streamSignal.addEventListener(
              'abort',
              () => {
                handleStreamSessionStopped(client);
              },
              { once: true },
            );
          }
        }
        return client.openStream(name, params, streamOptions).then((handle) => {
          void Promise.resolve().then(() => {
            queueMicrotask(() => {
              if (
                !closed &&
                listener !== null &&
                client === attached &&
                isStreamOpen(client)
              ) {
                markUsageDataPolicyInvalidationStreamAvailable(routeToken);
              }
            });
          });
          return handle;
        });
      },
    };
  }

  function ensureStream(): void {
    if (closed || listener === null || attaching) return;
    const client = options.client();
    if (client === null || client.signal.aborted) return;
    if (client === attached && (isLive(client) || recheck !== undefined))
      return;
    const failures = attachFailures.get(client) ?? 0;
    if (failures >= MAX_ATTACHES_PER_CONNECTION) return;
    clearTimeout(recheck);
    recheck = undefined;
    attached = client;
    attaching = true;
    markUsageDataPolicyInvalidationStreamUnavailable(routeToken);
    if (!watched.has(client.signal)) {
      watched.add(client.signal);
      client.signal.addEventListener('abort', ensureStream, { once: true });
    }
    subscription
      .attach(observeStreamClient(client))
      .then(
        () => {
          attachFailures.delete(client);
          if (!closed && listener !== null && isStreamOpen(client)) {
            markUsageDataPolicyInvalidationStreamAvailable(routeToken);
          } else if (!closed && listener !== null) {
            markUsageDataPolicyInvalidationStreamUnavailable(routeToken);
          }
          if (resyncOnOpen) {
            resyncOnOpen = false;
            emit({ name: 'resync' });
          }
        },
        (error: unknown) => {
          attachFailures.set(client, failures + 1);
          if (!closed && listener !== null) {
            markUsageDataPolicyInvalidationStreamUnavailable(routeToken);
          }
          log.warn('Preference events could not be followed.', error);
        },
      )
      .finally(() => {
        attaching = false;
        if (options.client() !== client) {
          ensureStream();
          return;
        }
        if (!client.signal.aborted && !isLive(client)) scheduleRecheck();
      });
  }

  const stopReconnecting = options.onReconnect(ensureStream);

  function connected(): PreferencesDocumentSessionClient {
    const client = options.client();
    if (client === null && options.waitingForAnotherBuild?.())
      throw anotherBuildUnavailable();
    if (client === null || client.signal.aborted)
      throw unavailable(
        'No background service session is open.',
        options.isReconnecting?.()
          ? DAEMON_PREFERENCES_RECONNECTING_CODE
          : DAEMON_PREFERENCES_UNAVAILABLE_CODE,
      );
    ensureStream();
    return client;
  }

  function call<R>(
    run: (client: PreferencesDocumentSessionClient) => Promise<R>,
  ): Promise<R> {
    return Promise.resolve().then(async () => {
      const client = connected();
      try {
        return await run(client);
      } catch (error) {
        throw (
          anotherBuildRefusal(client, error, options.isAnotherBuild) ??
          deferredByDaemon(client, error) ??
          error
        );
      }
    });
  }

  async function owner(): Promise<PreferencesDocumentOwnerClient> {
    try {
      return await options.ownerClient();
    } catch {
      throw unavailable(
        'No background service owner session is open.',
        DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE,
      );
    }
  }

  return {
    clientInstanceId: options.clientInstanceId,
    ownerClientInstanceId: options.ownerClientInstanceId,
    session: () => {
      const client = options.client();
      return client === null || client.signal.aborted ? null : client;
    },
    get: () => call((client) => client.query('core.config.document.get', {})),
    migrateNotificationOffer: () =>
      call((client) =>
        client.instruction('core.config.document.migrateNotificationOffer', {}),
      ).then((result) => result.document),
    update: (params, callOptions) =>
      call((client) =>
        client.instruction('core.config.document.update', params, callOptions),
      ),
    ownerUpdate: async (params, callOptions) => {
      const client = await owner();
      try {
        return await client.instruction(
          'core.config.document.ownerUpdate',
          params,
          callOptions,
        );
      } catch (error) {
        throw (
          definiteRefusal(error, DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE) ??
          error
        );
      }
    },
    acknowledgeLoadError: async (params) =>
      (await owner()).instruction('core.config.loadError.acknowledge', params),
    subscribe: (next) => {
      listener = next;
      markUsageDataPolicyInvalidationStreamUnavailable(routeToken);
      ensureStream();
      return () => {
        if (listener === next) {
          listener = null;
          clearTimeout(recheck);
          recheck = undefined;
          clearUsageDataPolicyInvalidationStreamStateOnClose(routeToken);
        }
      };
    },
    close: async () => {
      closed = true;
      listener = null;
      clearTimeout(recheck);
      recheck = undefined;
      clearUsageDataPolicyInvalidationStreamStateOnClose(routeToken);
      stopReconnecting();
      await subscription.close();
    },
  };
}
