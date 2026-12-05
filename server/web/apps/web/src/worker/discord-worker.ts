/**
 * Discord bot worker (CAN-9007): one process, separate from the web app,
 * that holds Discord's gateway connection and runs Discord's two job
 * consumers. Built with `pnpm --filter @canopy/web run build:worker:discord`
 * into `dist/discord-worker.js` and run as `node dist/discord-worker.js`
 * from the web image. Run exactly one replica: the gateway lease keeps a
 * second copy idle until the first releases or its lease expires.
 * `docs/discord-gateway-worker.md` has its config and how to run it.
 *
 * - Gateway (`lib/discord/gateway`): mentions and DMs enter the channel core
 *   in this process, through the workers' trusted entry point
 *   (`receiveTrustedEvent`). There is no HTTP ingress for them: the trust
 *   boundary is the bot token, which only this process and Discord's TLS
 *   gateway share. A restart resumes the Discord session from the last
 *   event it finished recording, so nothing is lost, and the core's
 *   record-once makes a replayed message a duplicate.
 * - Dispatch and reply consumers: pull Discord's two subscriptions and run
 *   the channel core's dispatch and reply workers, through the shared
 *   channel host (`channel-consumers.ts`, CAN-9039) that the Slack worker
 *   runs Telegram and the webhook on. Each starts only when its subscription
 *   is set; this worker never reads the shared subscriptions.
 * - Sweeper: the shared host's sweep over Discord's rows only. Once a
 *   minute it republishes Discord's pending rows whose publish failed, to
 *   Discord's own topic, in several passes while rows remain, and applies
 *   the channel tables' retention.
 *
 * Never-exit rule (as the Slack worker): no configuration, credential,
 * database or Pub/Sub state makes this process exit; it logs and idles
 * until a shutdown signal. Shutdown stops taking events, lets the event
 * being recorded finish, saves the gateway sequence, closes without ending
 * the Discord session, and drains the consumers.
 */
import { safeErrorMeta } from '@canopy/backend-logging';
import { Duration, PubSub, type Message } from '@google-cloud/pubsub';
import type { SubscriptionHandle } from '@canopy/pubsub';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { DiscordGatewayClient } from '@/lib/discord/gateway/gateway-client';
import { loggerFor } from '@/lib/logger';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import type { DiscordFetch } from '@/lib/messaging-channels/adapters/discord/rest';
import type { ChannelWorkers } from '@/lib/messaging-channels/core/channel-workers';
import {
  ChannelDispatchSubscriber,
  ChannelReplySubscriber,
  loadDiscordChannelConsumers,
  type ChannelSweep,
  type OpenChannelSubscription,
} from './channel-consumers';
import {
  createWorkerShutdown,
  installWorkerProcessHandlers,
  readDurationMs,
} from './shutdown';

type Env = Record<string, string | undefined>;
type Logger = ReturnType<typeof loggerFor>;

/** What the worker needs before anything connects. */
const REQUIRED_SETTINGS = [
  'DATABASE_URL',
  'DISCORD_APPLICATION_ID',
  'DISCORD_PUBLIC_KEY',
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'DEVICE_RELAY_URL',
] as const;

/** Names (never values) of the worker's missing settings. */
export function missingDiscordWorkerSettings(env: Env): string[] {
  return REQUIRED_SETTINGS.filter((name) => (env[name]?.trim() ?? '') === '');
}

const SUBSCRIBER_RESTART_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_FILE = '/tmp/heartbeat';
const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg';

type JobRole = 'dispatch' | 'reply';

function adaptSubscription(
  subscription: ReturnType<PubSub['subscription']>,
  logger: Logger,
  role: JobRole,
): SubscriptionHandle {
  return {
    onMessage(handler) {
      subscription.on('message', (message: Message) =>
        handler({
          id: message.id,
          data: message.data,
          attributes: message.attributes,
          ...(message.deliveryAttempt > 0
            ? { deliveryAttempt: message.deliveryAttempt }
            : {}),
          ack: () => {
            // A rejected ack must never become an unhandled rejection; the
            // message redelivers and finds its row done.
            void message.ackWithResponse().catch(() => {
              logger.error(`discord_worker.${role}_ack_failed`, {
                messageId: message.id,
              });
            });
          },
          nack: () => message.nack(),
        }),
      );
    },
    onError(handler) {
      subscription.on('error', handler);
    },
    async close() {
      await subscription.close();
    },
  };
}

async function defaultPrepareEnv(env: NodeJS.ProcessEnv): Promise<void> {
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(env, env.CANOPY_SECRET_FILES_DIR);
}

export interface DiscordWorkerDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly prepareEnv?: (env: NodeJS.ProcessEnv) => void | Promise<void>;
  readonly heartbeatFile?: string;
  readonly logger?: Logger;
}

export async function runDiscordWorker(
  deps: DiscordWorkerDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? loggerFor('discord-worker');
  const heartbeatFile = deps.heartbeatFile ?? DEFAULT_HEARTBEAT_FILE;
  let stopped = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  const subscribers: { stop(): Promise<void> }[] = [];
  let gateway: DiscordGatewayClient | undefined;
  let pool: HostedSessionPool | undefined;
  let pubsub: PubSub | undefined;
  let sweep: ChannelSweep | undefined;

  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'discord_worker.shutdown',
    drainMs: readDurationMs(env, 'DISCORD_WORKER_SHUTDOWN_DRAIN_MS', 30_000),
    cleanupMs: readDurationMs(env, 'DISCORD_WORKER_SHUTDOWN_CLEANUP_MS', 5_000),
    stopAccepting: () => {
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      sweep?.stop();
    },
    drain: () => {
      const sweeping = sweep?.inFlight();
      return [
        ...(gateway === undefined ? [] : [gateway.stop()]),
        ...subscribers.map((subscriber) => subscriber.stop()),
        ...(sweeping === undefined ? [] : [sweeping]),
      ];
    },
    inFlight: () => ({ subscribers: subscribers.length }),
    cleanup: {
      pubsub: async () => {
        await pubsub?.close();
      },
      database: async () => {
        if (pool !== undefined) {
          pool.closeAll();
          await pool.drain();
        }
        const { prisma } = await import('@/lib/prisma');
        await prisma.$disconnect();
      },
      launchDarkly: async () => {
        const { closeLaunchDarklyServerClient } =
          await import('@/lib/feature-flags/server');
        await closeLaunchDarklyServerClient();
      },
    },
  });
  const onInt = (): void => shutdown.onSignal('SIGINT');
  const onTerm = (): void => shutdown.onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);

  const writeHeartbeat = (): Promise<void> =>
    writeFile(heartbeatFile, `${Date.now()}\n`).catch((error: unknown) =>
      logger.error('discord_worker.heartbeat_failed', safeErrorMeta(error)),
    );

  async function startDiscord(): Promise<void> {
    // Loaded after the secrets are in the environment.
    const [
      { readDiscordConfig },
      { createDiscordWorkers },
      { createSlackWorkerSessionPool },
      { DiscordGatewayClient: GatewayClient },
      { createDiscordGatewayHandler },
      { createPrismaDiscordGatewaySessionStore },
      { PRISMA_DISCORD_GUILD_INSTALL_STORE },
      { DISCORD_GATEWAY_INTENTS },
      { discordRest },
      jobs,
    ] = await Promise.all([
      import('@/lib/discord/config'),
      import('@/lib/discord/workers'),
      import('@/lib/mcp-server/remotes/direct/runtime'),
      import('@/lib/discord/gateway/gateway-client'),
      import('@/lib/discord/gateway/ingest'),
      import('@/lib/discord/gateway/session-store'),
      import('@/lib/discord/guild-installs'),
      import('@/lib/messaging-channels/adapters/discord/gateway-events'),
      import('@/lib/messaging-channels/adapters/discord/rest'),
      import('@/lib/discord/job-publisher'),
    ]);
    const config = readDiscordConfig(env);
    if (config === null) {
      logger.warn('discord_worker.idle', { missing: ['DISCORD_*'] });
      return;
    }
    // The channel workers' own pool: a released session closes at once.
    const sessionPool = createSlackWorkerSessionPool();
    pool = sessionPool;
    const workers: ChannelWorkers | null = createDiscordWorkers({
      pool: () => sessionPool,
    });
    if (workers === null) {
      logger.warn('discord_worker.idle', { missing: ['BETTER_AUTH_URL'] });
      return;
    }
    const discordFetch: DiscordFetch = (input, init) => fetch(input, init);

    gateway = new GatewayClient({
      token: config.botToken,
      intents: DISCORD_GATEWAY_INTENTS,
      // The application id is the bot's user id; READY confirms it.
      botUserId: config.applicationId,
      gatewayUrl: async () => {
        const result = await discordRest(discordFetch, {
          method: 'GET',
          path: '/gateway/bot',
          auth: { kind: 'bot', token: config.botToken },
        });
        const url: unknown =
          result.ok && typeof result.body === 'object' && result.body !== null
            ? Reflect.get(result.body, 'url')
            : undefined;
        return typeof url === 'string' && url.startsWith('wss://')
          ? url
          : DEFAULT_GATEWAY_URL;
      },
      connect: (url, handlers) => {
        const socket = new WebSocket(url);
        socket.addEventListener('message', (event) => {
          if (typeof event.data === 'string') handlers.onMessage(event.data);
        });
        socket.addEventListener('close', (event) =>
          handlers.onClose(event.code),
        );
        // A failed connection also closes, which reconnects.
        socket.addEventListener('error', () => undefined);
        return {
          send: (data) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(data);
          },
          close: (code) => {
            try {
              socket.close(code);
            } catch {
              // Already closed.
            }
          },
        };
      },
      store: createPrismaDiscordGatewaySessionStore(config.applicationId),
      holder: randomUUID(),
      handle: createDiscordGatewayHandler({
        applicationId: config.applicationId,
        botToken: config.botToken,
        receive: (message) => workers.receiveTrustedEvent(message),
        installs: PRISMA_DISCORD_GUILD_INSTALL_STORE,
        fetch: discordFetch,
        now: () => new Date(),
        logger,
      }),
      logger,
    });
    const started = gateway;
    void started.start().catch((error: unknown) => {
      logger.error('discord_worker.gateway_failed', safeErrorMeta(error));
    });

    // Discord's consumers and sweeper, on the shared channel host over
    // Discord's own subscriptions and topic.
    const consumers = loadDiscordChannelConsumers(env, logger, workers, jobs);
    const projectId = env.GOOGLE_CLOUD_PROJECT?.trim() ?? '';
    if (projectId === '') {
      logger.warn('discord_worker.consumers_idle', {
        missing: ['GOOGLE_CLOUD_PROJECT'],
      });
    } else {
      const client = new PubSub({ projectId });
      pubsub = client;
      const open =
        (role: JobRole): OpenChannelSubscription =>
        ({ name, maxMessages, maxExtensionMs }) =>
          adaptSubscription(
            client.subscription(name, {
              flowControl: { maxMessages, allowExcessMessages: false },
              maxExtensionTime: Duration.from({ milliseconds: maxExtensionMs }),
            }),
            logger,
            role,
          );
      const runConsumer = (
        role: JobRole,
        setting: { readonly name: string; readonly value: string },
        create: () => {
          start(signal: AbortSignal): Promise<void>;
          waitForError(): Promise<unknown>;
          stop(): Promise<void>;
        },
      ): void => {
        if (setting.value === '') {
          logger.warn(`discord_worker.${role}_idle`, {
            missing: [setting.name],
          });
          return;
        }
        let current: { stop(): Promise<void> } | undefined;
        subscribers.push({
          stop: async (): Promise<void> => {
            await current?.stop();
          },
        });
        const startOnce = async (): Promise<void> => {
          if (stopped) return;
          const subscriber = create();
          current = subscriber;
          try {
            await subscriber.start(shutdown.signal);
            const error = await subscriber.waitForError();
            if (!stopped)
              logger.error(
                `discord_worker.${role}_stream_failed`,
                safeErrorMeta(error),
              );
          } catch (error) {
            logger.error(
              `discord_worker.${role}_start_failed`,
              safeErrorMeta(error),
            );
          }
          if (stopped) return;
          await subscriber.stop().catch(() => undefined);
          setTimeout(() => void startOnce(), SUBSCRIBER_RESTART_MS);
        };
        void startOnce();
      };
      runConsumer(
        'dispatch',
        {
          name: 'DISCORD_DISPATCH_PUBSUB_SUBSCRIPTION',
          value: consumers.dispatchSubscription,
        },
        () =>
          new ChannelDispatchSubscriber(
            consumers.dispatchSubscription,
            logger,
            open('dispatch'),
            consumers.registry,
            consumers.parseDispatch,
          ),
      );
      runConsumer(
        'reply',
        {
          name: 'DISCORD_REPLY_PUBSUB_SUBSCRIPTION',
          value: consumers.replySubscription,
        },
        () =>
          new ChannelReplySubscriber(
            consumers.replySubscription,
            logger,
            open('reply'),
            consumers.registry,
            consumers.parseReply,
          ),
      );
    }

    sweep = consumers.sweep;
    if (!stopped) sweep.start();
    logger.info('discord_worker.started', {});
  }

  try {
    void writeHeartbeat();
    timers.push(
      setInterval(() => void writeHeartbeat(), HEARTBEAT_INTERVAL_MS),
    );
    try {
      await (deps.prepareEnv ?? defaultPrepareEnv)(env);
    } catch (error) {
      logger.error('discord_worker.prepare_env_failed', safeErrorMeta(error));
    }
    const missing = missingDiscordWorkerSettings(env);
    if (missing.length > 0) {
      logger.warn('discord_worker.idle', { missing });
    } else if (!stopped) {
      try {
        await startDiscord();
      } catch (error) {
        logger.error('discord_worker.start_failed', safeErrorMeta(error));
      }
    }
    await new Promise<void>((resolve) => {
      if (shutdown.signal.aborted) resolve();
      else
        shutdown.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
    });
  } catch (error) {
    // Reachable only through a programming error, given the never-exit rule.
    await shutdown.run(error);
    throw error;
  } finally {
    await shutdown.run();
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

if (process.env.NODE_ENV !== 'test') {
  installWorkerProcessHandlers(loggerFor('discord-worker'));
  void runDiscordWorker().catch((error: unknown) => {
    loggerFor('discord-worker').error(
      'discord_worker.stopped',
      safeErrorMeta(error),
    );
    process.exitCode = 1;
  });
}
