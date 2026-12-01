// ---------------------------------------------------------------------------
// Real-time backplane: long-lived Postgres LISTEN client (CAN-387).
//
// A single dedicated `pg` Client per pod holds `LISTEN realtime_events`. It is
// kept separate from the Prisma connection pool because a `LISTEN` connection
// is long-lived and must not be recycled. The client is created lazily on the
// first subscribe and stays warm for the life of the pod.
//
// The NOTIFY payload carries an id + owner identity only — it decides only
// *whether to wake* a local subscriber. What a subscriber may *read* is gated
// separately by `ownerPredicate` on every DB read (see `sse-core.ts`), so a
// mis-keyed NOTIFY can never leak a row across scopes.
//
// The same client also holds `LISTEN web_core_pushes` (CAN-4155), whose payload
// is only a web core connection id, so web core pushes wake another pod's open
// stream without a second LISTEN connection. `LISTEN cloud_chat_feed`
// (CAN-5476) carries only a task's root chat id, so a committed chat change
// wakes every `core.chat.events` stream following that task.
// `LISTEN mcp_host_requests` (CAN-6176) carries only a desktop key's id, so a
// cloud chat's reach-back request wakes that desktop's request stream.
// `LISTEN web_core_runs` (CAN-6214) carries only a cloud run's operation id,
// so a recorded event or status change wakes every stream following it.
//
// Mirrors the Prisma singleton pattern (`src/lib/prisma.ts`) via a
// `globalForRealtime` guard so Next's standalone runtime (and dev HMR) reuse a
// single client instead of leaking one per module reload.
// ---------------------------------------------------------------------------

import { Client } from 'pg';
import { parse } from 'pg-connection-string';
import { loggerFor } from '@/lib/logger';

const REALTIME_CHANNEL = 'realtime_events';
export const WEB_CORE_PUSH_CHANNEL = 'web_core_pushes';
const CLOUD_CHAT_FEED_CHANNEL = 'cloud_chat_feed';
export const MCP_HOST_REQUEST_CHANNEL = 'mcp_host_requests';
export const WEB_CORE_RUN_CHANNEL = 'web_core_runs';
const INITIAL_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 5000;
const END_TIMEOUT_MS = 2000;
// Far above a healthy handshake or LISTEN round trip, far below the proxy's
// 330 s drain, so a stalled setup fails fast and the backoff loop retries.
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 10_000;
const logger = loggerFor('realtime');

export type RealtimeNotificationHandler = (payload: string) => void;
export type RealtimeShutdownHook = () => void;

interface RealtimeListenerState {
  client: Client | null;
  starting: Promise<void> | null;
  handler: RealtimeNotificationHandler | null;
  webCorePushHandler: RealtimeNotificationHandler | null;
  cloudChatFeedHandler: RealtimeNotificationHandler | null;
  mcpHostRequestHandler: RealtimeNotificationHandler | null;
  webCoreRunHandler: RealtimeNotificationHandler | null;
  backoffMs: number;
  shuttingDown: boolean;
  reconnecting: boolean;
  signalsBound: boolean;
  shutdownHooks: Set<RealtimeShutdownHook>;
}

const globalForRealtime = globalThis as unknown as {
  __canopyRealtimeListener?: RealtimeListenerState;
};

function getState(): RealtimeListenerState {
  if (!globalForRealtime.__canopyRealtimeListener) {
    globalForRealtime.__canopyRealtimeListener = {
      client: null,
      starting: null,
      handler: null,
      webCorePushHandler: null,
      cloudChatFeedHandler: null,
      mcpHostRequestHandler: null,
      webCoreRunHandler: null,
      backoffMs: INITIAL_BACKOFF_MS,
      shuttingDown: false,
      reconnecting: false,
      signalsBound: false,
      shutdownHooks: new Set(),
    };
  }
  return globalForRealtime.__canopyRealtimeListener;
}

function warn(message: string): void {
  logger.warn(message);
}

/**
 * Register the single notification handler. The subscriber registry owns it;
 * the listener simply forwards every matching NOTIFY payload to it.
 */
export function setRealtimeNotificationHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().handler = handler;
}

/** Register the handler for `web_core_pushes`, which owns its own channel. */
export function setWebCorePushHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().webCorePushHandler = handler;
}

/** Register the handler for `cloud_chat_feed`, notified by its trigger. */
export function setCloudChatFeedHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().cloudChatFeedHandler = handler;
}

/** Register the handler for `mcp_host_requests`, notified per desktop key. */
export function setMcpHostRequestHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().mcpHostRequestHandler = handler;
}

/** Register the handler for `web_core_runs`, notified by the run records. */
export function setWebCoreRunHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().webCoreRunHandler = handler;
}

/**
 * Register a hook run on pod shutdown (SIGTERM/SIGINT) before the client ends,
 * so open SSE streams can be aborted cleanly. Returns a deregister function.
 */
export function registerRealtimeShutdownHook(
  hook: RealtimeShutdownHook,
): () => void {
  const state = getState();
  state.shutdownHooks.add(hook);
  return () => {
    state.shutdownHooks.delete(hook);
  };
}

function bindSignals(state: RealtimeListenerState): void {
  if (state.signalsBound) {
    return;
  }
  state.signalsBound = true;
  const onSignal = (): void => {
    void stopRealtimeListener();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

async function connect(state: RealtimeListenerState): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is not set; realtime listener cannot connect',
    );
  }
  // pg throws a bad port from stream.connect before attaching its handlers,
  // which orphans its connect timer into a later uncaught error. So check the
  // port pg will use: its own parse (?port= over the URL port), else PGPORT,
  // else 5432, as in its ConnectionParameters val(). An unparsable URL throws
  // here exactly as new Client would.
  const port = parse(connectionString).port || process.env.PGPORT || 5432;
  const portNumber = Number.parseInt(String(port), 10); // pg's own read (connection-parameters.js:70)
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new Error(
      `Postgres port ${port} is not 1-65535; realtime listener cannot connect`,
    );
  }

  // pg reads connectionTimeoutMillis from these options, never from the URL.
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });

  client.on('notification', (message): void => {
    const handler =
      message.channel === REALTIME_CHANNEL
        ? state.handler
        : message.channel === WEB_CORE_PUSH_CHANNEL
          ? state.webCorePushHandler
          : message.channel === CLOUD_CHAT_FEED_CHANNEL
            ? state.cloudChatFeedHandler
            : message.channel === MCP_HOST_REQUEST_CHANNEL
              ? state.mcpHostRequestHandler
              : message.channel === WEB_CORE_RUN_CHANNEL
                ? state.webCoreRunHandler
                : null;
    if (message.payload && handler) {
      handler(message.payload);
    }
  });

  // Clear the lost client before scheduling, so a loop already in backoff
  // retries instead of exiting on it. Events from a replaced client are ignored.
  const onLost = (ended: boolean): void => {
    if (state.shuttingDown || state.client !== client) {
      return;
    }
    state.client = null;
    if (!ended) {
      client.end().catch((endError: unknown) => {
        warn(`failed to end lost listener client: ${String(endError)}`);
      });
    }
    void scheduleReconnect(state);
  };

  client.on('error', (error): void => {
    warn(`pg listener error: ${String(error)}`);
    onLost(false);
  });

  client.on('end', (): void => {
    onLost(true);
  });

  try {
    await client.connect();
    for (const channel of [
      REALTIME_CHANNEL,
      WEB_CORE_PUSH_CHANNEL,
      CLOUD_CHAT_FEED_CHANNEL,
      MCP_HOST_REQUEST_CHANNEL,
      WEB_CORE_RUN_CHANNEL,
    ]) {
      // A per-query timeout wins over any query_timeout in DATABASE_URL, and
      // covers only this query, not the idle LISTEN session. pg 8.20 reads it
      // (client.js:623); @types/pg's QueryConfig doesn't declare it yet.
      const listen = {
        text: `LISTEN ${channel}`,
        query_timeout: QUERY_TIMEOUT_MS,
      };
      await client.query(listen);
    }
  } catch (error) {
    // A half-set-up client would stay connected (and maybe LISTENing) forever.
    // Hold state.starting until it closes, but bounded: pg 8.20's end() never
    // settles when connect() threw before its socket close handler was attached.
    // shortcut: a close stuck past END_TIMEOUT_MS can leave one half-closed client
    // briefly, until pg finishes it; force-close only if review or prod shows an
    // open socket leaking after the timeout.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      client.end().catch((endError: unknown) => {
        warn(
          `failed to end half-connected listener client: ${String(endError)}`,
        );
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, END_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    // end() above stops pg from emitting the 'error' that used to start the
    // backoff loop, so start it here. A no-op inside the loop or on shutdown.
    void scheduleReconnect(state);
    throw error;
  }

  state.client = client;
  state.backoffMs = INITIAL_BACKOFF_MS;
}

// The only way to connect: overlapping callers, the reconnect loop included,
// share one in-flight connect, so a second client can never overwrite the first.
function startConnect(state: RealtimeListenerState): Promise<void> {
  state.starting ??= connect(state).finally(() => {
    state.starting = null;
  });
  return state.starting;
}

async function scheduleReconnect(state: RealtimeListenerState): Promise<void> {
  if (state.shuttingDown || state.reconnecting) {
    return;
  }

  state.reconnecting = true;
  try {
    const previous = state.client;
    state.client = null;
    if (previous) {
      try {
        await previous.end();
      } catch (error) {
        warn(`failed to end stale listener client: ${String(error)}`);
      }
    }

    for (;;) {
      const delay = state.backoffMs;
      state.backoffMs = Math.min(state.backoffMs * 2, MAX_BACKOFF_MS);

      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });

      if (state.shuttingDown || state.client) {
        return;
      }

      try {
        await startConnect(state);
        return;
      } catch (error) {
        warn(`reconnect failed: ${String(error)}`);
      }
    }
  } finally {
    state.reconnecting = false;
  }
}

/**
 * Ensure the LISTEN client is connected. Idempotent and concurrency-safe:
 * overlapping callers share the same in-flight connect promise.
 */
export async function ensureRealtimeListener(): Promise<void> {
  const state = getState();
  state.shuttingDown = false;
  bindSignals(state);

  if (state.client) {
    return;
  }
  return startConnect(state);
}

/**
 * Tear down the listener on pod shutdown: run shutdown hooks (close streams),
 * then end the client. Safe to call multiple times.
 */
export async function stopRealtimeListener(): Promise<void> {
  const state = getState();
  state.shuttingDown = true;

  for (const hook of state.shutdownHooks) {
    try {
      hook();
    } catch (error) {
      warn(`shutdown hook threw: ${String(error)}`);
    }
  }
  state.shutdownHooks.clear();

  const client = state.client;
  state.client = null;
  if (client) {
    try {
      await client.end();
    } catch (error) {
      warn(`failed to end listener client on shutdown: ${String(error)}`);
    }
  }
}
