import { safeErrorMeta } from '@canopy/backend-logging';
import {
  Duration,
  PubSub,
  type Message,
  type Subscription,
} from '@google-cloud/pubsub';
import {
  AsyncSubscriber,
  type IncomingMessage,
  type MessageContext,
  type SubscriptionHandle,
  type TransportLogger,
} from '@canopy/pubsub';
import { writeFile } from 'node:fs/promises';
import { loggerFor, type WebLogger } from '@/lib/logger';
import {
  parseSlackDispatchJob,
  type SlackDispatchJob,
} from '@/lib/slack/dispatch-publisher';
import type { SlackDispatchConsumer } from '@/lib/slack/dispatch-composition';
import type { SlackCopyContext } from '@/lib/slack/dispatch-copy';
import type { SlackReplyConsumer } from '@/lib/slack/reply-composition';
import {
  parseSlackReplyJob,
  type SlackReplyJob,
} from '@/lib/slack/reply-publisher';
import type { SlackWorkerSessions } from '@/lib/slack/worker-composition';
import {
  CHANNEL_DISPATCH_MAX_MESSAGES,
  CHANNEL_REPLY_MAX_MESSAGES,
  ChannelDispatchSubscriber,
  ChannelReplySubscriber,
  loadChannelConsumers,
  type ChannelSweep,
  type OpenChannelSubscription,
} from './channel-consumers';
import {
  createWorkerShutdown,
  installWorkerProcessHandlers,
  readDurationMs,
} from './shutdown';

type Env = Record<string, string | undefined>;
type Role = 'dispatch' | 'reply' | 'channel_dispatch' | 'channel_reply';
type NotReadyOutcome = 'missing' | 'failed';

const REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'SLACK_DISPATCH_PUBSUB_SUBSCRIPTION',
  'SLACK_REPLY_PUBSUB_SUBSCRIPTION',
] as const;

const DISPATCH_REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'SLACK_DISPATCH_PUBSUB_SUBSCRIPTION',
  'SLACK_REPLY_PUBSUB_TOPIC',
  'DATABASE_URL',
  'SLACK_APP_ID',
  'DEVICE_RELAY_URL',
] as const;

export function missingDispatchSettings(env: Env): string[] {
  return DISPATCH_REQUIRED_SETTINGS.filter(
    (name) => (env[name]?.trim() ?? '') === '',
  );
}

const REPLY_REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'SLACK_REPLY_PUBSUB_SUBSCRIPTION',
  'DATABASE_URL',
  'SLACK_APP_ID',
  'DEVICE_RELAY_URL',
] as const;

export function missingReplySettings(env: Env): string[] {
  return REPLY_REQUIRED_SETTINGS.filter(
    (name) => (env[name]?.trim() ?? '') === '',
  );
}

const DISPATCH_MAX_MESSAGES = 4;
const DISPATCH_MAX_EXTENSION_MS = 180_000;
const REPLY_MAX_MESSAGES = 8;
const REPLY_MAX_EXTENSION_MS = 240_000;
const LAUNCH_DARKLY_READY_TIMEOUT_MS = 5_000;

function adaptMessage(
  message: Message,
  logger: SlackWorkerLogger,
  role: Role,
): IncomingMessage {
  return {
    id: message.id,
    data: message.data,
    attributes: message.attributes,
    ...(message.deliveryAttempt > 0
      ? { deliveryAttempt: message.deliveryAttempt }
      : {}),
    ack: () => {
      void message.ackWithResponse().catch(() => {
        logger.error(`slack_worker.${role}_ack_failed`, {
          messageId: message.id,
        });
      });
    },
    nack: () => message.nack(),
  };
}

function adaptSubscription(
  subscription: Subscription,
  logger: SlackWorkerLogger,
  role: Role,
): SubscriptionHandle {
  return {
    onMessage(handler) {
      subscription.on('message', (message: Message) =>
        handler(adaptMessage(message, logger, role)),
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

class SlackDispatchSubscriber extends AsyncSubscriber<SlackDispatchJob | null> {
  protected readonly subscriptionName: string;
  protected readonly enabled = true;
  protected readonly logger: TransportLogger;
  protected override readonly maxConcurrentMessages = DISPATCH_MAX_MESSAGES;

  constructor(
    private readonly pubsub: PubSub,
    subscriptionName: string,
    private readonly workerLogger: SlackWorkerLogger,
    private readonly consumer: SlackDispatchConsumer,
  ) {
    super();
    this.subscriptionName = subscriptionName;
    this.logger = workerLogger;
  }

  protected createSubscription(): Promise<SubscriptionHandle> {
    return Promise.resolve(
      adaptSubscription(
        this.pubsub.subscription(this.subscriptionName, {
          flowControl: {
            maxMessages: this.flowControl().maxMessages,
            allowExcessMessages: false,
          },
          maxExtensionTime: Duration.from({
            milliseconds: DISPATCH_MAX_EXTENSION_MS,
          }),
        }),
        this.workerLogger,
        'dispatch',
      ),
    );
  }

  protected acceptsMessage(): boolean {
    return true;
  }

  protected decode(message: IncomingMessage): SlackDispatchJob | null {
    return parseSlackDispatchJob(
      message.data.toString('utf8'),
      message.attributes,
    );
  }

  protected async handle(
    job: SlackDispatchJob | null,
    context: MessageContext,
  ): Promise<void> {
    const result = await this.consumer.handle(job, {
      deliveryAttempt: context.deliveryAttempt,
      signal: context.signal,
    });
    if (result === 'nack') context.nack();
  }
}

interface SlackReplyDelivery {
  readonly job: SlackReplyJob | null;
  readonly deliveryAttempt: number | undefined;
}

class SlackReplySubscriber extends AsyncSubscriber<SlackReplyDelivery> {
  protected readonly subscriptionName: string;
  protected readonly enabled = true;
  protected readonly logger: TransportLogger;
  protected override readonly maxConcurrentMessages = REPLY_MAX_MESSAGES;

  constructor(
    private readonly pubsub: PubSub,
    subscriptionName: string,
    private readonly workerLogger: SlackWorkerLogger,
    private readonly consumer: SlackReplyConsumer,
  ) {
    super();
    this.subscriptionName = subscriptionName;
    this.logger = workerLogger;
  }

  protected createSubscription(): Promise<SubscriptionHandle> {
    return Promise.resolve(
      adaptSubscription(
        this.pubsub.subscription(this.subscriptionName, {
          flowControl: {
            maxMessages: this.flowControl().maxMessages,
            allowExcessMessages: false,
          },
          maxExtensionTime: Duration.from({
            milliseconds: REPLY_MAX_EXTENSION_MS,
          }),
        }),
        this.workerLogger,
        'reply',
      ),
    );
  }

  protected acceptsMessage(): boolean {
    return true;
  }

  protected decode(message: IncomingMessage): SlackReplyDelivery {
    return {
      job: parseSlackReplyJob(message.data.toString('utf8')),
      deliveryAttempt: message.deliveryAttempt,
    };
  }

  protected async handle(
    delivery: SlackReplyDelivery,
    context: MessageContext,
  ): Promise<void> {
    const result = await this.consumer.handle(delivery.job, {
      deliveryAttempt: delivery.deliveryAttempt,
      signal: context.signal,
    });
    if (result === 'nack') context.nack();
  }
}

interface ConsumerSubscriber {
  start(signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  waitForError(): Promise<unknown>;
  inFlightCount(): number;
}

function channelSweepInFlight(
  sweep: ChannelSweep | undefined,
): Promise<void>[] {
  const running = sweep?.inFlight();
  return running === undefined ? [] : [running];
}

function withTimeout(task: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    task,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface SlackWorkerConfig {
  projectId: string;
  dispatchSubscription: string;
  replySubscription: string;
  missing: string[];
  topicsPresent: { dispatch: boolean; reply: boolean };
}

export function readSlackWorkerConfig(env: Env): SlackWorkerConfig {
  const read = (name: string): string => env[name]?.trim() ?? '';
  return {
    projectId: read('GOOGLE_CLOUD_PROJECT'),
    dispatchSubscription: read('SLACK_DISPATCH_PUBSUB_SUBSCRIPTION'),
    replySubscription: read('SLACK_REPLY_PUBSUB_SUBSCRIPTION'),
    missing: REQUIRED_SETTINGS.filter((name) => read(name) === ''),
    topicsPresent: {
      dispatch: read('SLACK_DISPATCH_PUBSUB_TOPIC') !== '',
      reply: read('SLACK_REPLY_PUBSUB_TOPIC') !== '',
    },
  };
}

export interface SlackPubSubClient {
  subscription(name: string): { exists(): Promise<[boolean]> };
  close(): Promise<void>;
}

type SlackWorkerLogger = Pick<WebLogger, 'info' | 'warn' | 'error'>;

export interface SlackWorkerDeps {
  env?: NodeJS.ProcessEnv;
  createPubSub?: (
    projectId: string,
  ) => SlackPubSubClient | Promise<SlackPubSubClient>;
  prepareEnv?: (env: NodeJS.ProcessEnv) => void | Promise<void>;
  heartbeatFile?: string;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  logger?: SlackWorkerLogger;
}

class SlackProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Pub/Sub subscription probe timed out after ${timeoutMs}ms`);
    this.name = 'SlackProbeTimeoutError';
  }
}

function existsWithTimeout(
  probe: () => Promise<[boolean]>,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new SlackProbeTimeoutError(timeoutMs)),
      timeoutMs,
    );
    let pending: Promise<[boolean]>;
    try {
      pending = probe();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    pending.then(
      ([exists]) => {
        clearTimeout(timer);
        resolve(exists);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface ConsumerLoop {
  readonly role: Role;
  start(): Promise<void>;
  clearTimer(): void;
  drain(): Promise<void>[];
  inFlightCount(): number;
  client(): PubSub | undefined;
}

interface SubscriptionState {
  role: Role;
  name: string;
  ready: boolean;
  lastOutcome: NotReadyOutcome | undefined;
  inFlight: Promise<void> | undefined;
}

const DEFAULT_HEARTBEAT_FILE = '/tmp/heartbeat';
const HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_PROBE_INTERVAL_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

async function createAuthenticatedPubSub(projectId: string): Promise<PubSub> {
  const pubsub = new PubSub({ projectId });
  try {
    await pubsub.auth.getClient();
  } catch (error) {
    await pubsub.close().catch(() => undefined);
    throw error;
  }
  return pubsub;
}

async function defaultPrepareEnv(env: NodeJS.ProcessEnv): Promise<void> {
  const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
  ensureDatabaseUrl(env, env.CANOPY_SECRET_FILES_DIR);
}

export async function runSlackWorker(
  deps: SlackWorkerDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? loggerFor('slack-worker');
  const createPubSub = deps.createPubSub ?? createAuthenticatedPubSub;
  const prepareEnv = deps.prepareEnv ?? defaultPrepareEnv;
  const heartbeatFile = deps.heartbeatFile ?? DEFAULT_HEARTBEAT_FILE;
  const probeIntervalMs = deps.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let probeTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let sessions: SlackWorkerSessions | undefined;
  const loops: ConsumerLoop[] = [];
  let launchDarklyLoaded = false;
  let pubsub: SlackPubSubClient | undefined;
  let pendingPubSub: Promise<SlackPubSubClient> | undefined;
  const states: SubscriptionState[] = [];
  let dispatchConsumer: SlackDispatchConsumer | undefined;
  let trackingWaker:
    | import('@/lib/slack/tracking-waker').SlackTrackingWaker
    | undefined;
  let closeReplyPublisher: (() => Promise<void>) | undefined;
  let channelSweep: ChannelSweep | undefined;
  let config: SlackWorkerConfig = readSlackWorkerConfig(env);

  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'slack_worker.shutdown',
    drainMs: readDurationMs(env, 'SLACK_WORKER_SHUTDOWN_DRAIN_MS', 30_000),
    cleanupMs: readDurationMs(env, 'SLACK_WORKER_SHUTDOWN_CLEANUP_MS', 5_000),
    stopAccepting: () => {
      stopped = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (probeTimer) clearInterval(probeTimer);
      for (const loop of loops) loop.clearTimer();
      trackingWaker?.stop();
      channelSweep?.stop();
    },
    drain: () => [
      ...states.flatMap((state) => (state.inFlight ? [state.inFlight] : [])),
      ...loops.flatMap((loop) => loop.drain()),
      ...(trackingWaker?.inFlight() ? [trackingWaker.inFlight()] : []),
      ...channelSweepInFlight(channelSweep),
    ],
    inFlight: () => ({
      readySubscriptions: states
        .filter((state) => state.ready)
        .map((state) => state.role),
      ...Object.fromEntries(
        loops.map((loop) => [`${loop.role}InFlight`, loop.inFlightCount()]),
      ),
    }),
    cleanup: {
      pubsub: async () => {
        const clients = [pubsub, ...loops.map((loop) => loop.client())].flatMap(
          (client) => (client ? [client] : []),
        );
        const closing = clients.map((client) => client.close());
        if (dispatchConsumer) closing.push(dispatchConsumer.closePublisher());
        if (closeReplyPublisher) closing.push(closeReplyPublisher());
        for (const result of await Promise.allSettled(closing)) {
          if (result.status === 'rejected') {
            logger.error(
              'slack_worker.pubsub_close_failed',
              safeErrorMeta(result.reason),
            );
          }
        }
      },
      database: async () => {
        if (!sessions) return;
        await sessions.closeSessions();
        const { prisma } = await import('@/lib/prisma');
        await prisma.$disconnect();
      },
      launchDarkly: async () => {
        if (!launchDarklyLoaded) return;
        const { closeLaunchDarklyServerClient } =
          await import('@/lib/feature-flags/server');
        await closeLaunchDarklyServerClient();
      },
    },
  });
  const onInt = () => shutdown.onSignal('SIGINT');
  const onTerm = () => shutdown.onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);

  const writeHeartbeat = (): Promise<void> =>
    writeFile(heartbeatFile, `${Date.now()}\n`).catch((error: unknown) =>
      logger.error('slack_worker.heartbeat_failed', safeErrorMeta(error)),
    );

  const record = (
    state: SubscriptionState,
    outcome: 'ready' | NotReadyOutcome,
    error: unknown,
  ): void => {
    if (outcome === 'ready') {
      state.ready = true;
      logger.info('slack_worker.subscription_ready', {
        subscription: state.name,
        role: state.role,
      });
      if (states.every((s) => s.ready) && probeTimer) {
        clearInterval(probeTimer);
        probeTimer = undefined;
      }
      return;
    }
    const level = state.lastOutcome === outcome ? 'warn' : 'error';
    state.lastOutcome = outcome;
    const meta = {
      subscription: state.name,
      role: state.role,
      project: config.projectId,
      reprobeMs: probeIntervalMs,
    };
    if (outcome === 'missing') {
      logger[level]('slack_worker.subscription_missing', meta);
    } else {
      logger[level]('slack_worker.probe_failed', {
        ...meta,
        ...safeErrorMeta(error),
      });
    }
  };

  const getPubSub = (): Promise<SlackPubSubClient> => {
    if (pubsub) return Promise.resolve(pubsub);
    pendingPubSub ??= Promise.resolve()
      .then(() => createPubSub(config.projectId))
      .then(
        (client) => {
          pendingPubSub = undefined;
          pubsub = client;
          return client;
        },
        (error: unknown) => {
          pendingPubSub = undefined;
          throw error;
        },
      );
    return pendingPubSub;
  };

  const probe = async (state: SubscriptionState): Promise<void> => {
    let outcome: 'ready' | NotReadyOutcome;
    let failure: unknown;
    try {
      const exists = await existsWithTimeout(
        async () => (await getPubSub()).subscription(state.name).exists(),
        probeTimeoutMs,
      );
      outcome = exists ? 'ready' : 'missing';
    } catch (error) {
      outcome = 'failed';
      failure = error;
    }
    record(state, outcome, failure);
  };

  const tick = (): void => {
    if (stopped) return;
    for (const state of states) {
      if (state.ready || state.inFlight) continue;
      state.inFlight = probe(state)
        .catch((error: unknown) => {
          logger.error('slack_worker.probe_failed', {
            subscription: state.name,
            role: state.role,
            ...safeErrorMeta(error),
          });
        })
        .finally(() => {
          state.inFlight = undefined;
        });
    }
  };

  const createConsumerLoop = (
    role: Role,
    subscriptionName: string,
    maxMessages: number,
    create: (client: PubSub) => ConsumerSubscriber,
  ): ConsumerLoop => {
    let client: PubSub | undefined;
    let subscriber: ConsumerSubscriber | undefined;
    let starting: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const startSubscriber = async (): Promise<void> => {
      if (stopped || subscriber || starting) return;
      starting = (async () => {
        if (stopping) await stopping;
        if (stopped) return;
        let active: PubSub;
        try {
          active =
            client ?? (await createAuthenticatedPubSub(config.projectId));
          client = active;
        } catch (error) {
          logger.error(
            `slack_worker.${role}_start_failed`,
            safeErrorMeta(error),
          );
          return;
        }
        if (stopped) return;
        const next = create(active);
        subscriber = next;
        try {
          await next.start(shutdown.signal);
        } catch (error) {
          subscriber = undefined;
          logger.error(
            `slack_worker.${role}_start_failed`,
            safeErrorMeta(error),
          );
          return;
        }
        logger.info(`slack_worker.${role}_started`, { maxMessages });
        void next.waitForError().then((error: unknown) => {
          if (subscriber !== next) return;
          logger.error(
            `slack_worker.${role}_stream_error`,
            safeErrorMeta(error),
          );
          subscriber = undefined;
          stopping = next
            .stop()
            .catch((stopError: unknown) => {
              logger.error(
                `slack_worker.${role}_stop_failed`,
                safeErrorMeta(stopError),
              );
            })
            .finally(() => {
              stopping = undefined;
            });
        });
      })().finally(() => {
        starting = undefined;
      });
      await starting;
    };

    return {
      role,
      start: async () => {
        if (stopped) return;
        timer = setInterval(() => {
          void startSubscriber();
        }, probeIntervalMs);
        await startSubscriber();
      },
      clearTimer: () => {
        if (timer) clearInterval(timer);
      },
      drain: () => [
        ...(starting ? [starting] : []),
        ...(subscriber ? [subscriber.stop()] : []),
        ...(stopping ? [stopping] : []),
      ],
      inFlightCount: () => subscriber?.inFlightCount() ?? 0,
      client: () => client,
    };
  };

  const loadSessions = async (): Promise<SlackWorkerSessions | undefined> => {
    if (sessions) return sessions;
    try {
      const { createSlackWorkerSessions } =
        await import('@/lib/slack/worker-composition');
      sessions = createSlackWorkerSessions();
    } catch (error) {
      logger.error('slack_worker.sessions_load_failed', safeErrorMeta(error));
    }
    return sessions;
  };

  const loadTrackingWaker = async (): Promise<
    import('@/lib/slack/tracking-waker').SlackTrackingWaker | undefined
  > => {
    try {
      const { readSlackReplyPublisherConfig } =
        await import('@/lib/slack/reply-publisher');
      if (!readSlackReplyPublisherConfig(env).enabled) {
        logger.info('slack_worker.tracking_waker_idle', {
          missing: ['SLACK_REPLY_PUBSUB_TOPIC'],
        });
        return undefined;
      }
      const [
        { createSlackTrackingWaker },
        publisher,
        { CHANNEL_SLACK_TRACKING_WAKE_STORE },
      ] = await Promise.all([
        import('@/lib/slack/tracking-waker'),
        import('@/lib/slack/reply-publisher-composition'),
        import('@/lib/slack/channel-tables/reply-store'),
      ]);
      closeReplyPublisher = publisher.closeSlackReplyPublisher;
      return createSlackTrackingWaker({
        store: CHANNEL_SLACK_TRACKING_WAKE_STORE,
        publish: publisher.publishSlackReplyJob,
        logger,
      });
    } catch (error) {
      logger.error(
        'slack_worker.tracking_waker_load_failed',
        safeErrorMeta(error),
      );
      return undefined;
    }
  };

  const startConsumers = async (): Promise<void> => {
    const pending: ConsumerLoop[] = [];

    const dispatchMissing = missingDispatchSettings(env);
    let dispatchComposition:
      | typeof import('@/lib/slack/dispatch-composition')
      | undefined;
    if (dispatchMissing.length === 0) {
      try {
        dispatchComposition = await import('@/lib/slack/dispatch-composition');
      } catch (error) {
        logger.error('slack_worker.dispatch_load_failed', safeErrorMeta(error));
      }
    }
    const copy = dispatchComposition?.resolveSlackBotCopyContext(env) ?? null;
    const dispatchPool =
      dispatchComposition !== undefined && copy !== null
        ? (await loadSessions())?.pool
        : undefined;
    if (
      dispatchComposition === undefined ||
      copy === null ||
      dispatchPool === undefined
    ) {
      if (
        dispatchMissing.length > 0 ||
        (dispatchComposition !== undefined && copy === null)
      ) {
        logger.info('slack_worker.dispatch_idle', {
          missing:
            dispatchMissing.length > 0 ? dispatchMissing : ['link_origin'],
        });
      }
    } else {
      const active = dispatchComposition.createSlackDispatchConsumer(
        copy,
        dispatchPool,
      );
      dispatchConsumer = active;
      pending.push(
        createConsumerLoop(
          'dispatch',
          env.SLACK_DISPATCH_PUBSUB_SUBSCRIPTION?.trim() ?? '',
          DISPATCH_MAX_MESSAGES,
          (client) =>
            new SlackDispatchSubscriber(
              client,
              env.SLACK_DISPATCH_PUBSUB_SUBSCRIPTION?.trim() ?? '',
              logger,
              active,
            ),
        ),
      );
    }

    const replyMissing = missingReplySettings(env);
    let replyComposition:
      | typeof import('@/lib/slack/reply-composition')
      | undefined;
    let replyCopy: SlackCopyContext | null = null;
    if (replyMissing.length === 0) {
      try {
        replyComposition = await import('@/lib/slack/reply-composition');
        const { resolveSlackBotCopyContext } =
          await import('@/lib/slack/dispatch-composition');
        replyCopy = resolveSlackBotCopyContext(env);
      } catch (error) {
        logger.error('slack_worker.reply_load_failed', safeErrorMeta(error));
      }
    }
    const replyPool =
      replyComposition !== undefined && replyCopy !== null
        ? (await loadSessions())?.pool
        : undefined;
    if (
      replyComposition === undefined ||
      replyCopy === null ||
      replyPool === undefined
    ) {
      if (
        replyMissing.length > 0 ||
        (replyComposition !== undefined && replyCopy === null)
      ) {
        logger.info('slack_worker.reply_idle', {
          missing: replyMissing.length > 0 ? replyMissing : ['link_origin'],
        });
      }
    } else {
      const waker = await loadTrackingWaker();
      const active = replyComposition.createSlackReplyConsumer(
        replyCopy,
        replyPool,
        { trackingEnabled: waker !== undefined },
      );
      if (waker !== undefined) {
        trackingWaker = waker;
        waker.start();
      }
      pending.push(
        createConsumerLoop(
          'reply',
          env.SLACK_REPLY_PUBSUB_SUBSCRIPTION?.trim() ?? '',
          REPLY_MAX_MESSAGES,
          (client) =>
            new SlackReplySubscriber(
              client,
              env.SLACK_REPLY_PUBSUB_SUBSCRIPTION?.trim() ?? '',
              logger,
              active,
            ),
        ),
      );
    }

    const channels = await loadChannelConsumers(
      env,
      logger,
      async () => (await loadSessions())?.pool,
    );
    if (channels !== undefined) {
      const open =
        (client: PubSub, role: Role): OpenChannelSubscription =>
        ({ name, maxMessages, maxExtensionMs }) =>
          adaptSubscription(
            client.subscription(name, {
              flowControl: { maxMessages, allowExcessMessages: false },
              maxExtensionTime: Duration.from({
                milliseconds: maxExtensionMs,
              }),
            }),
            logger,
            role,
          );
      pending.push(
        createConsumerLoop(
          'channel_dispatch',
          channels.dispatchSubscription,
          CHANNEL_DISPATCH_MAX_MESSAGES,
          (client) =>
            new ChannelDispatchSubscriber(
              channels.dispatchSubscription,
              logger,
              open(client, 'channel_dispatch'),
              channels.registry,
              channels.parseDispatch,
              channels.dispatchJobs,
            ),
        ),
        createConsumerLoop(
          'channel_reply',
          channels.replySubscription,
          CHANNEL_REPLY_MAX_MESSAGES,
          (client) =>
            new ChannelReplySubscriber(
              channels.replySubscription,
              logger,
              open(client, 'channel_reply'),
              channels.registry,
              channels.parseReply,
            ),
        ),
      );
      channelSweep = channels.sweep;
    }

    if (pending.length === 0) return;
    try {
      const { readyLaunchDarklyServerClient } =
        await import('@/lib/feature-flags/server');
      launchDarklyLoaded = true;
      await withTimeout(
        readyLaunchDarklyServerClient(),
        LAUNCH_DARKLY_READY_TIMEOUT_MS,
      );
    } catch (error) {
      logger.warn('slack_worker.launch_darkly_not_ready', safeErrorMeta(error));
    }
    if (stopped) return;
    loops.push(...pending);
    channelSweep?.start();
    await Promise.all(pending.map((loop) => loop.start()));
  };

  try {
    await writeHeartbeat();
    if (shutdown.signal.aborted) return;
    heartbeatTimer = setInterval(() => {
      void writeHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);

    try {
      await prepareEnv(env);
    } catch (error) {
      logger.error('slack_worker.database_url_failed', safeErrorMeta(error));
    }
    if (shutdown.signal.aborted) return;

    config = readSlackWorkerConfig(env);
    await startConsumers();
    if (shutdown.signal.aborted) return;
    if (config.missing.length > 0) {
      logger.info('slack_worker.idle', {
        missing: config.missing,
        topicsPresent: config.topicsPresent,
      });
    } else {
      states.push(
        {
          role: 'dispatch',
          name: config.dispatchSubscription,
          ready: false,
          lastOutcome: undefined,
          inFlight: undefined,
        },
        {
          role: 'reply',
          name: config.replySubscription,
          ready: false,
          lastOutcome: undefined,
          inFlight: undefined,
        },
      );
      probeTimer = setInterval(tick, probeIntervalMs);
      tick();
    }

    await new Promise<void>((resolve) => {
      if (shutdown.signal.aborted) resolve();
      else
        shutdown.signal.addEventListener('abort', () => resolve(), {
          once: true,
        });
    });
  } catch (error) {
    await shutdown.run(error);
    throw error;
  } finally {
    await shutdown.run();
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

if (process.env.NODE_ENV !== 'test') {
  installWorkerProcessHandlers(loggerFor('slack-worker'));
  void runSlackWorker().catch((error: unknown) => {
    loggerFor('slack-worker').error(
      'slack_worker.stopped',
      safeErrorMeta(error),
    );
    process.exitCode = 1;
  });
}
