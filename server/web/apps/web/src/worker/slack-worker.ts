/**
 * Slack bot worker (CAN-7618): one process hosting both Slack consumers.
 *
 * The dispatch consumer (CAN-7607, `lib/slack/dispatch.ts`) pulls the
 * dispatch subscription and sends each recorded mention to the sender's
 * linked computer. The reply consumer (CAN-7608, `lib/slack/reply.ts`) pulls
 * the reply subscription and posts the Orchestrator's answer, or one terminal
 * status, back in the thread. Each starts only when everything it needs is
 * configured (see `missingDispatchSettings` and `missingReplySettings`) and
 * the bot's link origin resolves; otherwise it logs
 * `slack_worker.dispatch_idle` or `slack_worker.reply_idle` and its jobs wait
 * in the subscription instead of being consumed and dropped. Both share one
 * session pool (`lib/slack/worker-composition.ts`).
 *
 * Delivery notes the consumers must honor (from the infrastructure
 * repository's `pubsub-slack.tf`): delivery is at-least-once, so both consumers
 * must be idempotent. The dispatch subscription dead-letters after 5 delivery
 * attempts. The reply consumer polls by nacking: the subscription backs off
 * 10, 20, 40 and 80 s, then 90 s, against a 100-attempt maximum (about 145
 * minutes) that Pub/Sub enforces only best-effort. Its 2-hour clock from the
 * send normally ends a row first; `deliveryAttempt` 95 is the backstop when
 * the counter runs ahead. With no `deliveryAttempt` the clock is the only
 * bound.
 *
 * The probe uses `Subscription#exists()`, which needs
 * `pubsub.subscriptions.get` (infrastructure grants `roles/pubsub.viewer` on
 * both worker subscriptions for it). The consumers must not gate message
 * handling on that probe succeeding, and they don't. A stream error is
 * logged and that role's subscriber restarts on the next probe interval;
 * only one subscriber per role exists at a time.
 *
 * Work tracking (slack work tracking): a tracked reply row parks between
 * updates with its job acked, so the reply consumer also runs the tracking
 * waker (`lib/slack/tracking-waker.ts`), which republishes due rows. It
 * starts only when the reply publisher is configured
 * (`SLACK_REPLY_PUBSUB_TOPIC`); otherwise it logs
 * `slack_worker.tracking_waker_idle` and no row starts tracking.
 *
 * Shutdown: stopping fires the abort signal, so a handler waiting on another
 * copy's claim nacks at once and in-flight work releases its claim and
 * nacks. The drain waits for both subscribers' handlers; cleanup then closes
 * the worker's sessions and waits for their lease releases before
 * disconnecting the database.
 *
 * Never-exit rule: the web release deploys with `helm --atomic`, so a worker
 * that exits at boot rolls back the whole release. No configuration,
 * credential, database or Pub/Sub state makes this worker throw or exit;
 * every failure (a failed secret or database URL preparation included) is
 * logged and the process idles until a shutdown signal.
 */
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
// `channel_*`: the channel-table consumers (CAN-9005, `channel-consumers.ts`).
type Role = 'dispatch' | 'reply' | 'channel_dispatch' | 'channel_reply';
type NotReadyOutcome = 'missing' | 'failed';

const REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'SLACK_DISPATCH_PUBSUB_SUBSCRIPTION',
  'SLACK_REPLY_PUBSUB_SUBSCRIPTION',
] as const;

/** What the dispatch consumer needs to start (CAN-7607). */
const DISPATCH_REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'SLACK_DISPATCH_PUBSUB_SUBSCRIPTION',
  'SLACK_REPLY_PUBSUB_TOPIC',
  'DATABASE_URL',
  'SLACK_APP_ID',
  'DEVICE_RELAY_URL',
] as const;

/** Names (never values) of the dispatch consumer's missing settings. */
export function missingDispatchSettings(env: Env): string[] {
  return DISPATCH_REQUIRED_SETTINGS.filter(
    (name) => (env[name]?.trim() ?? '') === '',
  );
}

/** What the reply consumer needs to start (CAN-7608). */
const REPLY_REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'SLACK_REPLY_PUBSUB_SUBSCRIPTION',
  'DATABASE_URL',
  'SLACK_APP_ID',
  'DEVICE_RELAY_URL',
] as const;

/** Names (never values) of the reply consumer's missing settings. */
export function missingReplySettings(env: Env): string[] {
  return REPLY_REQUIRED_SETTINGS.filter(
    (name) => (env[name]?.trim() ?? '') === '',
  );
}

/** Dispatch handlers at once; each holds a DB connection and a lease slot. */
const DISPATCH_MAX_MESSAGES = 4;
/** A full claim wait plus the work timeout, with margin. */
const DISPATCH_MAX_EXTENSION_MS = 180_000;
/**
 * Reply handlers at once. A handler holds no DB connection across its wait,
 * and waits on one computer share one pooled session.
 */
const REPLY_MAX_MESSAGES = 8;
/** The reply work timeout (90 s) plus the claim lease, with margin. */
const REPLY_MAX_EXTENSION_MS = 240_000;
/** How long the first message waits for the flag client to warm up. */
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
    // The client reports 0 without a dead-letter policy; leave it unset so
    // the subscriber's default of 1 applies.
    ...(message.deliveryAttempt > 0
      ? { deliveryAttempt: message.deliveryAttempt }
      : {}),
    ack: () => {
      // A rejected ack must never become an unhandled rejection, which
      // `installWorkerProcessHandlers` treats as fatal. The message then
      // redelivers and finds its row completed.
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

/** The dispatch subscription's consumer over `handleSlackDispatchJob`. */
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

  /** Every message reaches `handle`, which acks a malformed one. */
  protected acceptsMessage(): boolean {
    return true;
  }

  /** Never throws: a malformed job decodes to `null`, never a nack. */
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

/** A reply job with Pub/Sub's own counter, unset when it gave none. */
interface SlackReplyDelivery {
  readonly job: SlackReplyJob | null;
  readonly deliveryAttempt: number | undefined;
}

/** The reply subscription's consumer over `handleSlackReplyJob`. */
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

  /** Every message reaches `handle`, which acks a malformed one. */
  protected acceptsMessage(): boolean {
    return true;
  }

  /**
   * Never throws: a malformed job decodes to `null`. The subscriber's
   * context defaults a missing attempt to 1, so the raw value is kept here.
   */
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

/** The lifecycle both roles' subscribers share. */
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
  /** Names (never values) of the required settings that are empty. */
  missing: string[];
  /** Informational: the publishers' topics, never required by this worker. */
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

/** The slice of `PubSub` this bootstrap uses; `PubSub` satisfies it. */
export interface SlackPubSubClient {
  subscription(name: string): { exists(): Promise<[boolean]> };
  close(): Promise<void>;
}

type SlackWorkerLogger = Pick<WebLogger, 'info' | 'warn' | 'error'>;

export interface SlackWorkerDeps {
  /** The process environment; `prepareEnv` may add secret-file values to it. */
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

/**
 * Runs `probe` bounded by `timeoutMs`. The installed client exposes no timeout
 * option on `exists()`, so this races a timer. The abandoned call keeps its
 * rejection handler, so a late failure never becomes an unhandled rejection
 * (which `installWorkerProcessHandlers` treats as fatal).
 */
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

/**
 * Creates the client and resolves its credentials before any RPC.
 *
 * Load-bearing for the never-exit rule: the generated Pub/Sub client calls
 * `this.initialize().catch(err => { throw err; })` on every RPC, so a
 * credential failure inside the first `exists()` surfaces as an unhandled
 * rejection, which `installWorkerProcessHandlers` treats as fatal. Resolving
 * the credentials here, in a promise this worker handles, means the RPC stub
 * is only built once authentication already works. `getClient()` does not
 * cache a failure, so the next probe tick retries with a fresh client.
 */
async function createAuthenticatedPubSub(projectId: string): Promise<PubSub> {
  const pubsub = new PubSub({ projectId });
  try {
    await pubsub.auth.getClient();
  } catch (error) {
    // No RPC client exists yet, so this close only releases the instance; its
    // outcome cannot change the reported credential failure.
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
  // The worker's shared session pool, once either consumer is wired.
  let sessions: SlackWorkerSessions | undefined;
  // One loop per consumer role: its own Pub/Sub client and at most one
  // subscriber at a time.
  const loops: ConsumerLoop[] = [];
  let launchDarklyLoaded = false;
  let pubsub: SlackPubSubClient | undefined;
  let pendingPubSub: Promise<SlackPubSubClient> | undefined;
  const states: SubscriptionState[] = [];
  let dispatchConsumer: SlackDispatchConsumer | undefined;
  // The work-tracking waker, when the reply publisher is configured.
  let trackingWaker:
    | import('@/lib/slack/tracking-waker').SlackTrackingWaker
    | undefined;
  let closeReplyPublisher: (() => Promise<void>) | undefined;
  // The channel-table sweeper, while the channel consumers run (CAN-9005).
  let channelSweep: ChannelSweep | undefined;
  // Re-read after `prepareEnv`, which may load settings from secret files.
  let config: SlackWorkerConfig = readSlackWorkerConfig(env);

  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'slack_worker.shutdown',
    drainMs: readDurationMs(env, 'SLACK_WORKER_SHUTDOWN_DRAIN_MS', 30_000),
    cleanupMs: readDurationMs(env, 'SLACK_WORKER_SHUTDOWN_CLEANUP_MS', 5_000),
    // Synchronous. The abort signal fires right after, so dispatch waiters
    // nack at once and in-flight work releases its claim and nacks.
    stopAccepting: () => {
      stopped = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (probeTimer) clearInterval(probeTimer);
      for (const loop of loops) loop.clearTimer();
      trackingWaker?.stop();
      channelSweep?.stop();
    },
    // In-flight probes are already bounded by `probeTimeoutMs`; the
    // subscriber's stop waits for its handlers, bounded by the drain budget.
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
        // A creation still pending past the drain resolves with no RPC client
        // attached, so it holds nothing open.
        const clients = [pubsub, ...loops.map((loop) => loop.client())].flatMap(
          (client) => (client ? [client] : []),
        );
        const closing = clients.map((client) => client.close());
        if (dispatchConsumer) closing.push(dispatchConsumer.closePublisher());
        // Safe to call twice.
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
      // In sequence: releasing a session's lease is a database write.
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
    // Error on the first occurrence and on every change, warn on repeats, so
    // a long-lived misconfiguration stays visible without paging every minute.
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

  // One client shared by both probes, created lazily. A factory failure (for
  // example bad credentials) is a failed probe for each caller and is retried
  // on the next tick with a fresh attempt.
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
      // The timeout bounds client creation and the RPC together.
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
      // Probes run independently; skip one that is ready or still in flight.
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

  /**
   * One role's subscriber lifecycle: start, restart after a stream error on
   * the probe interval, and stop. Log event names stay per role
   * (`dispatch_*`, `reply_*`).
   */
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
        // The previous subscriber finishes stopping first: one at a time.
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
        // Ref'd like the heartbeat; restarts a subscriber after a stream error.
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

  /** Loads the shared wiring once, for whichever consumers can start. */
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

  /** The work-tracking waker, or undefined when it can't publish. */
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
        { slackTrackingWakeStoreFor },
        { readSlackTableMode },
      ] = await Promise.all([
        import('@/lib/slack/tracking-waker'),
        import('@/lib/slack/reply-publisher-composition'),
        import('@/lib/slack/channel-tables/stores'),
        import('@/lib/slack/channel-tables/mode'),
      ]);
      closeReplyPublisher = publisher.closeSlackReplyPublisher;
      return createSlackTrackingWaker({
        // One table set per tick (CAN-9008).
        store: async () =>
          slackTrackingWakeStoreFor(await readSlackTableMode()),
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

    // The dispatch consumer (CAN-7607).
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

    // The reply consumer (CAN-7608).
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
      // Work tracking needs the waker, and the waker needs the reply
      // publisher (`SLACK_REPLY_PUBSUB_TOPIC` isn't a reply requirement):
      // without it, rows keep the one-result path.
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

    // The channel-table consumers (CAN-9005): Telegram, on their own
    // subscriptions. Slack's consumers above don't depend on them.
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
    // Flags are evaluated on every job; don't judge the first ones against
    // defaults while the client warms up. Once, before either consumer.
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
    // Liveness first, before any step that can fail.
    await writeHeartbeat();
    if (shutdown.signal.aborted) return;
    // Deliberately ref'd (unlike the digest and cloud run supervisor workers,
    // whose subscribers hold the loop open): while idle this timer is the only
    // handle keeping the process alive, and signal listeners do not.
    heartbeatTimer = setInterval(() => {
      void writeHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);

    try {
      await prepareEnv(env);
    } catch (error) {
      // Not fatal, by the never-exit rule: a secret or URL failure is logged.
      // Without a database URL neither consumer starts.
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
      // Ref'd for the same reason as the heartbeat; cleared once both are
      // ready or at shutdown.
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
  installWorkerProcessHandlers(loggerFor('slack-worker'));
  void runSlackWorker().catch((error: unknown) => {
    loggerFor('slack-worker').error(
      'slack_worker.stopped',
      safeErrorMeta(error),
    );
    process.exitCode = 1;
  });
}
