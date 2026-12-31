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

/*
 * The daemon preference client's route over real daemon sessions (CAN-7991,
 * CAN-5722). Reads and open writes go over the interface session; owner
 * writes and the notice acknowledgement over the owner session, the only one
 * that can hold `core.config.document.own`. Commit events come from
 * `core.events.subscribe` on the interface session, family `core.config`.
 *
 * The preference store constructs it only under a daemon-owned preferences
 * row (CAN-5722 F1c1), over `electron-daemon-access`'s session getters; the
 * compiled rows select that daemon-owned path (CAN-8422). It never opens,
 * leases or starts a daemon. With no session open
 * a call fails as `DAEMON_PREFERENCES_UNAVAILABLE_CODE` before anything is
 * sent, a definite refusal and never an unknown outcome, so a caller (the
 * preference outbox, CAN-7993) can hold the save and send it later. No call
 * falls back to Electron main's own document.
 */

/** Nothing was sent: no daemon session, or this app is not its owner. */
export const DAEMON_PREFERENCES_UNAVAILABLE_CODE =
  'core.config.daemonUnavailable';

/**
 * COMPATIBILITY DEBT (CAN-5722 item 12): another build's daemon refused the
 * call as an operation it doesn't serve or grant, so nothing ran. Unavailable,
 * so the outbox holds the save, but the daemon was reached: no health latch.
 */
export const DAEMON_PREFERENCES_ANOTHER_BUILD_CODE =
  'core.config.daemonAnotherBuild';

/** Nothing was sent: no owner session, as when this app isn't the daemon's owner. */
export const DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE =
  'core.config.ownerUnavailable';

/** A live session's daemon answered `unavailable`, as its write latch does (CAN-8139). */
export const DAEMON_PREFERENCES_DEFERRED_CODE = 'core.config.daemonDeferred';

const REACHED_REFUSAL_CODES: ReadonlySet<string> = new Set([
  DAEMON_PREFERENCES_ANOTHER_BUILD_CODE,
  DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE,
  DAEMON_PREFERENCES_DEFERRED_CODE,
]);

/**
 * An `unavailable` refusal that doesn't show the daemon unreachable: its
 * interface session reached it. Only the rest latch health.
 */
export function isReachedDaemonPreferencesRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyClientError)) return false;
  const { code } = error.payload;
  return code !== undefined && REACHED_REFUSAL_CODES.has(code);
}

/** Delay between bounded stream-attachment retries on a live session. */
export const DAEMON_PREFERENCES_EVENTS_RECHECK_MS = 250;
/** Failed stream openings on one connection before waiting for another. */
const MAX_ATTACHES_PER_CONNECTION = 3;

type ConfigDocumentGetParams = z.input<typeof ConfigDocumentGetParamsSchema>;
type ConfigLoadErrorAcknowledgeParams = z.input<
  typeof ConfigLoadErrorAcknowledgeParamsSchema
>;
type ConfigLoadErrorAcknowledgeResult = z.output<
  typeof ConfigLoadErrorAcknowledgeResultSchema
>;

/**
 * The interface session calls the route makes: what `ElectronDaemonClient`
 * carries for the daemon-owned preferences document.
 */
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

/** The owner session calls: what `ElectronDaemonOwnerClient` carries. */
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
  /** The interface session's client instance id: its commits' `publishedBy`. */
  readonly clientInstanceId: string;
  /** The owner session's client instance id, for its commits' echoes. */
  readonly ownerClientInstanceId: string;
  /** The established interface session's client, or null; read at each call. */
  readonly client: () => PreferencesDocumentSessionClient | null;
  /** The owner session's client; rejects while there is none. Read at each owner call. */
  readonly ownerClient: () => Promise<PreferencesDocumentOwnerClient>;
  /** Rechecks the event stream when an established interface session is reached. */
  readonly onReconnect: (listener: () => void) => () => void;
  /**
   * Whether the session's daemon is another build of this app (CAN-8121).
   * Without it every refusal stays typed.
   */
  readonly isAnotherBuild?: (identity: CanopyRuntimeIdentity) => boolean;
  readonly log: { warn(message: string, error?: unknown): void };
}

export interface DaemonPreferencesRoute extends PreferencesDocumentRoute {
  /** Ends the event subscription and its rechecks. */
  close(): Promise<void>;
}

function unavailable(
  message: string,
  code:
    | typeof DAEMON_PREFERENCES_UNAVAILABLE_CODE
    | typeof DAEMON_PREFERENCES_OWNER_UNAVAILABLE_CODE = DAEMON_PREFERENCES_UNAVAILABLE_CODE,
): CanopyClientError {
  return new CanopyClientError({
    kind: 'unavailable',
    code,
    message,
    // Not `same_idempotency_key` or `never`: either reads as a write whose
    // outcome is unknown, and this one never left the app.
    retry: { kind: 'same_request' },
  });
}

/**
 * An older build lists no `core.config.document.*`, so its client refuses the
 * call before sending it (`capability_unavailable`); one that lists it
 * without the grant refuses at dispatch (`permission_denied`). The same build
 * never does, so its refusal stays typed.
 */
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
  return new CanopyClientError({
    kind: 'unavailable',
    code: DAEMON_PREFERENCES_ANOTHER_BUILD_CODE,
    message:
      "The background service is another version of this app and can't save preferences yet.",
    retry: { kind: 'same_request' },
  });
}

/**
 * A definite `unavailable` the daemon answered: `same_request`, or its write
 * latch's refusal, which arrives as `same_idempotency_key` like an unknown
 * outcome and is told apart by its reason (CAN-8593). Answered as
 * `same_request` with `code`, so it's held and never replayed as unknown.
 */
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

/**
 * A definite refusal on a session still live: the daemon was reached, so it
 * never latches health. A closed connection or an unknown outcome keeps its
 * own error.
 */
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
    } catch {
      // A failing policy listener must not disrupt preference event delivery.
    }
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
    } catch {
      // A failing policy listener must not disrupt preference event delivery.
    }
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

/**
 * Subscribe to daemon-side usage-data policy invalidation ticks delivered on
 * the shared `core.config` event stream (cloud-account custody updates,
 * workspace-context updates, or stream gaps; CAN-9905).
 */
export function subscribeDaemonUsageDataPolicyInvalidated(
  listener: () => void,
): () => void {
  usageDataPolicyInvalidationListeners.add(listener);
  return (): void => {
    usageDataPolicyInvalidationListeners.delete(listener);
  };
}

/**
 * Whether an active `core.config` invalidation stream has failed or ended and
 * has not yet reattached. While true, usage-data policy consumers fail closed
 * so daemon-only organization prohibitions cannot be missed on a healthy RPC
 * socket (CAN-9905).
 */
export function isDaemonUsageDataPolicyInvalidationStreamUnavailable(): boolean {
  return unavailableUsageDataPolicyInvalidationRoutes.size > 0;
}

/**
 * Subscribe to `core.config` invalidation stream availability transitions
 * (`'unavailable'` on terminal stream end/error or failed attach; `'available'`
 * once reattached and live; CAN-9905).
 */
export function subscribeDaemonUsageDataPolicyInvalidationStreamState(
  listener: (state: UsageDataPolicyInvalidationStreamState) => void,
): () => void {
  usageDataPolicyInvalidationStreamStateListeners.add(listener);
  return (): void => {
    usageDataPolicyInvalidationStreamStateListeners.delete(listener);
  };
}

/** One delivery as the client's event; anything it cannot read is a resync. */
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
  // Subscribers ignore names they do not know.
  return null;
}

export function createDaemonPreferencesRoute(
  options: DaemonPreferencesRouteOptions,
): DaemonPreferencesRoute {
  const { log } = options;
  const routeToken = Symbol('daemon-preferences-route');
  let listener: ((event: PreferencesDocumentEvent) => void) | null = null;
  let closed = false;
  // Set by a snapshot (first open, a new daemon, an expired cursor): the
  // stream then starts at the daemon's latest entry, so the document is
  // re-read once it is open and nothing committed before it is missed.
  let resyncOnOpen = false;
  let attached: PreferencesDocumentSessionClient | null = null;
  let attaching = false;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  /** Consecutive failed openings per connection. */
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
      // Gate policy reads/capture while cursor recovery or initial open is in
      // progress; policy consumers refresh only once the stream is `'open'`.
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
          // Covers mid-stream snapshot_required reopens that complete without a
          // new attach() call; wait one microtask turn past `await openStream`
          // so subscription.ts has transitioned authority.state to `'open'`.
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

  /** Keeps one stream open on the current session; never connects. */
  function ensureStream(): void {
    if (closed || listener === null || attaching) return;
    const client = options.client();
    // The session owner retries connections and announces each reach. Polling
    // here while it is absent keeps this route and its host graph alive.
    if (client === null || client.signal.aborted) return;
    if (client === attached && isLive(client)) return;
    const failures = attachFailures.get(client) ?? 0;
    // This connection keeps refusing: its end (the abort listener) looks for
    // the next one.
    if (failures >= MAX_ATTACHES_PER_CONNECTION) return;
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
        // A reach can arrive while the previous connection is still attaching.
        // Follow its replacement now, even if that notification was coalesced.
        if (options.client() !== client) {
          ensureStream();
          return;
        }
        if (!client.signal.aborted && !isLive(client)) scheduleRecheck();
      });
  }

  const stopReconnecting = options.onReconnect(ensureStream);

  /** The interface session's client; a call with none is never sent. */
  function connected(): PreferencesDocumentSessionClient {
    const client = options.client();
    if (client === null || client.signal.aborted)
      throw unavailable('No background service session is open.');
    // A call is a good moment to notice a stream that ended.
    ensureStream();
    return client;
  }

  /** An interface call; a reached daemon's refusal reads as nothing sent. */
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
      // Held, never latched: the owner session reaches only a daemon this
      // process spawned, and the interface session reports reachability.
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
        // The owner session reports no reachability, so neither does its refusal.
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
      // Gate policy consumers until the invalidation stream reaches `'open'`.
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
