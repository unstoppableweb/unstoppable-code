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

export function setRealtimeNotificationHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().handler = handler;
}

export function setWebCorePushHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().webCorePushHandler = handler;
}

export function setCloudChatFeedHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().cloudChatFeedHandler = handler;
}

export function setMcpHostRequestHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().mcpHostRequestHandler = handler;
}

export function setWebCoreRunHandler(
  handler: RealtimeNotificationHandler,
): void {
  getState().webCoreRunHandler = handler;
}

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
  const port = parse(connectionString).port || process.env.PGPORT || 5432;
  const portNumber = Number.parseInt(String(port), 10);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new Error(
      `Postgres port ${port} is not 1-65535; realtime listener cannot connect`,
    );
  }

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
      const listen = {
        text: `LISTEN ${channel}`,
        query_timeout: QUERY_TIMEOUT_MS,
      };
      await client.query(listen);
    }
  } catch (error) {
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
    void scheduleReconnect(state);
    throw error;
  }

  state.client = client;
  state.backoffMs = INITIAL_BACKOFF_MS;
}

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

export async function ensureRealtimeListener(): Promise<void> {
  const state = getState();
  state.shuttingDown = false;
  bindSignals(state);

  if (state.client) {
    return;
  }
  return startConnect(state);
}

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
