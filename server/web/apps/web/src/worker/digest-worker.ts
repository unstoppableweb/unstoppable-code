import { safeErrorMeta } from '@canopy/backend-logging';
import { writeFile } from 'node:fs/promises';
import {
  createWorkerShutdown,
  installWorkerProcessHandlers,
  readDurationMs,
} from './shutdown';
import {
  Duration,
  PubSub,
  type Message,
  type SubscriberOptions,
  type Subscription,
} from '@google-cloud/pubsub';
import {
  AsyncSubscriber,
  type IncomingMessage,
  type MessageContext,
  type SubscriptionHandle,
} from '@canopy/pubsub';
import { loggerFor, type WebLogger } from '@/lib/logger';
import {
  deserializeDigestJobEvent,
  type DigestJobEvent,
} from '@/lib/digests/job-event';
import { digestClaimLeaseMs } from '@/lib/digests/config';

interface DigestWorkerConfig {
  enabled: boolean;
  projectId: string;
  subscriptionName: string;
  maxConcurrentMessages: number;
}

const PUBSUB_MAX_ACK_DEADLINE_MS = 10 * 60 * 1000;
const PUBSUB_MIN_ACK_DEADLINE_MS = 10 * 1000;

export function digestSubscriberOptions(
  maxMessages: number,
  claimLeaseMs: number = digestClaimLeaseMs(),
): SubscriberOptions {
  return {
    flowControl: {
      maxMessages,
      allowExcessMessages: false,
    },
    minAckDeadline: Duration.from({
      milliseconds: Math.max(
        PUBSUB_MIN_ACK_DEADLINE_MS,
        Math.min(claimLeaseMs, PUBSUB_MAX_ACK_DEADLINE_MS),
      ),
    }),
    maxExtensionTime: Duration.from({ milliseconds: claimLeaseMs }),
  };
}

function readConfig(
  env: Record<string, string | undefined>,
): DigestWorkerConfig {
  const parsedConcurrency = Number(env.DIGEST_WORKER_CONCURRENCY);
  return {
    enabled: env.DIGEST_WORKER_ENABLED === 'true',
    projectId: env.GOOGLE_CLOUD_PROJECT?.trim() ?? '',
    subscriptionName: env.DIGEST_PUBSUB_SUBSCRIPTION?.trim() ?? '',
    maxConcurrentMessages:
      Number.isInteger(parsedConcurrency) && parsedConcurrency > 0
        ? Math.min(parsedConcurrency, 50)
        : 5,
  };
}

function adaptMessage(message: Message): IncomingMessage {
  return {
    id: message.id,
    data: message.data,
    attributes: message.attributes,
    ...(message.deliveryAttempt === undefined
      ? {}
      : { deliveryAttempt: message.deliveryAttempt }),
    ack: () => {
      void message.ackWithResponse().catch(() => {
        loggerFor('digest-worker').error('Pub/Sub acknowledgment failed', {
          messageId: message.id,
        });
      });
    },
    nack: () => message.nack(),
  };
}

const SUBSCRIPTION_REPROBE_MS = 60_000;

function idleSubscription(options: {
  probe: () => Promise<Subscription | null>;
  logger: WebLogger;
  subscriptionName: string;
  intervalMs?: number;
}): SubscriptionHandle {
  let messageHandler: ((message: IncomingMessage) => void) | undefined;
  let errorHandler: ((error: unknown) => void) | undefined;
  let attached: Subscription | undefined;
  let stopped = false;

  const timer = setInterval(() => {
    if (stopped) return;
    void options
      .probe()
      .then((subscription) => {
        if (stopped || !subscription || attached) return;
        attached = subscription;
        clearInterval(timer);
        options.logger.info(
          'digest subscription now exists; worker attaching and resuming',
          { subscription: options.subscriptionName },
        );
        if (messageHandler) {
          subscription.on('message', (message) =>
            messageHandler?.(adaptMessage(message)),
          );
        }
        if (errorHandler) subscription.on('error', errorHandler);
      })
      .catch((error: unknown) => {
        options.logger.warn('digest subscription re-probe failed', {
          subscription: options.subscriptionName,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, options.intervalMs ?? SUBSCRIPTION_REPROBE_MS);

  return {
    onMessage(handler) {
      messageHandler = handler;
    },
    onError(handler) {
      errorHandler = handler;
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      if (attached) await attached.close();
    },
  };
}

function adaptSubscription(subscription: Subscription): SubscriptionHandle {
  return {
    onMessage(handler) {
      subscription.on('message', (message) => handler(adaptMessage(message)));
    },
    onError(handler) {
      subscription.on('error', handler);
    },
    async close() {
      await subscription.close();
    },
  };
}

export class DigestSubscriber extends AsyncSubscriber<DigestJobEvent> {
  protected readonly enabled: boolean;
  protected readonly subscriptionName: string;
  protected readonly logger: WebLogger;
  protected override readonly maxConcurrentMessages: number;
  private readonly pubsub: PubSub;

  constructor(
    private readonly config: DigestWorkerConfig,
    logger: WebLogger,
    pubsub?: PubSub,
  ) {
    super();
    this.enabled = config.enabled;
    this.subscriptionName = config.subscriptionName;
    this.maxConcurrentMessages = config.maxConcurrentMessages;
    this.logger = logger;
    this.pubsub = pubsub ?? new PubSub({ projectId: config.projectId });
  }

  protected async createSubscription(): Promise<SubscriptionHandle> {
    if (!this.config.projectId || !this.subscriptionName) {
      throw new Error(
        'Digest worker enabled without project/subscription configuration',
      );
    }
    const subscription = this.pubsub.subscription(
      this.subscriptionName,
      digestSubscriberOptions(this.flowControl().maxMessages),
    );
    let exists = true;
    try {
      [exists] = await subscription.exists();
    } catch (error) {
      this.logger.error(
        'digest subscription probe failed; worker is idle and will re-probe',
        {
          subscription: this.subscriptionName,
          project: this.config.projectId,
          reprobeMs: SUBSCRIPTION_REPROBE_MS,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return this.idleUntilSubscriptionExists();
    }
    if (!exists) {
      this.logger.error(
        'digest subscription does not exist; worker is idle and will re-probe',
        {
          subscription: this.subscriptionName,
          project: this.config.projectId,
          reprobeMs: SUBSCRIPTION_REPROBE_MS,
        },
      );
      return this.idleUntilSubscriptionExists();
    }
    return adaptSubscription(subscription);
  }

  private idleUntilSubscriptionExists(): SubscriptionHandle {
    return idleSubscription({
      logger: this.logger,
      subscriptionName: this.subscriptionName,
      probe: async () => {
        const candidate = this.pubsub.subscription(
          this.subscriptionName,
          digestSubscriberOptions(this.flowControl().maxMessages),
        );
        const [nowExists] = await candidate.exists();
        return nowExists ? candidate : null;
      },
    });
  }

  protected acceptsMessage(message: IncomingMessage): boolean {
    return message.attributes.schemaVersion === '1';
  }

  protected decode(message: IncomingMessage): DigestJobEvent {
    const event = deserializeDigestJobEvent(message.data.toString('utf8'));
    if (
      message.attributes.digestExternalId &&
      message.attributes.digestExternalId !== event.digestExternalId
    ) {
      throw new Error('Digest event attributes do not match body');
    }
    return event;
  }

  protected async handle(
    event: DigestJobEvent,
    context: MessageContext,
  ): Promise<void> {
    this.serviceModule ??= import('@/lib/digests/digest-service');
    const { generateDigest } = await this.serviceModule;
    const outcome = await generateDigest(event, { signal: context.signal });
    if (outcome === 'busy') {
      this.logger.info('digest delivery found live claim; nacking for retry', {
        digestExternalId: event.digestExternalId,
        deliveryAttempt: context.deliveryAttempt,
      });
      context.nack();
    }
  }

  abandonInFlight(): void {
    this.abandonActiveMessages();
  }

  private serviceModule:
    | Promise<typeof import('@/lib/digests/digest-service')>
    | undefined;

  async closeDatabase(): Promise<void> {
    if (!this.serviceModule) return;
    await this.serviceModule;
    const { prisma } = await import('@/lib/prisma');
    await prisma.$disconnect();
  }

  private closePromise: Promise<void> | undefined;

  override stop(): Promise<void> {
    this.closePromise ??= (async (): Promise<void> => {
      let stopError: unknown;
      let failed = false;
      try {
        await super.stop();
      } catch (error) {
        failed = true;
        stopError = error;
      }
      try {
        await this.pubsub.close();
      } catch (error) {
        this.logger.warn('digest worker pubsub close failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!failed) {
          failed = true;
          stopError = error;
        }
      }
      if (failed) throw stopError;
    })();
    return this.closePromise;
  }
}

const DRAIN_TIMEOUT_MS = 30_000;

type StopOutcome = 'drained' | 'failed' | 'timeout';

export async function stopWithinDeadline(
  subscriber: Pick<
    DigestSubscriber,
    'stop' | 'inFlightCount' | 'abandonInFlight'
  >,
  logger: WebLogger,
  timeoutMs: number = DRAIN_TIMEOUT_MS,
  budget?: AbortSignal,
): Promise<StopOutcome> {
  const stopping = Promise.resolve().then(() => subscriber.stop());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandonCalled = false;
  const abandon = () => {
    if (abandonCalled) return;
    abandonCalled = true;
    subscriber.abandonInFlight();
  };
  let expire!: () => void;
  const timeout = new Promise<StopOutcome>((resolve) => {
    expire = () => {
      abandon();
      resolve('timeout');
    };
    if (budget) {
      if (budget.aborted) expire();
      else budget.addEventListener('abort', expire, { once: true });
    } else timer = setTimeout(expire, timeoutMs);
  });
  const outcome = await Promise.race<StopOutcome>([
    stopping
      .then(() => 'drained' as const)
      .catch((error: unknown) => {
        logger.error('digest worker stop failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        return 'failed' as const;
      }),
    timeout,
  ]);
  if (timer !== undefined) clearTimeout(timer);
  budget?.removeEventListener('abort', expire);
  if (outcome !== 'drained') {
    logger.warn('digest worker did not drain cleanly; abandoning in-flight', {
      outcome,
      inFlightCount: subscriber.inFlightCount(),
    });
    abandon();
  }
  return outcome;
}

const HEARTBEAT_FILE = '/tmp/heartbeat';
const HEARTBEAT_INTERVAL_MS = 30_000;

export async function runDigestWorker(): Promise<void> {
  const logger = loggerFor('digest-worker');
  const subscriber = new DigestSubscriber(readConfig(process.env), logger);
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const shutdown = createWorkerShutdown({
    logger,
    eventPrefix: 'digest.shutdown',
    drainMs: readDurationMs(
      process.env,
      'DIGEST_WORKER_SHUTDOWN_DRAIN_MS',
      30_000,
    ),
    cleanupMs: readDurationMs(
      process.env,
      'DIGEST_WORKER_SHUTDOWN_CLEANUP_MS',
      5_000,
    ),
    stopAccepting: () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    },
    drain: (budget) =>
      stopWithinDeadline(subscriber, logger, DRAIN_TIMEOUT_MS, budget),
    inFlight: () => ({ inFlightCount: subscriber.inFlightCount() }),
    cleanup: {
      database: () => subscriber.closeDatabase(),
      launchdarkly: async () => {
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
    writeFile(HEARTBEAT_FILE, `${Date.now()}\n`).catch((error: unknown) =>
      logger.error('digest heartbeat file write failed', {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  try {
    const { ensureDatabaseUrl } = await import('../../docker/database-url.mjs');
    ensureDatabaseUrl(process.env, process.env.CANOPY_SECRET_FILES_DIR);
    await writeHeartbeat();
    if (shutdown.signal.aborted) return;
    heartbeatTimer = setInterval(() => {
      void writeHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();
    await subscriber.start(shutdown.signal);
    if (shutdown.signal.aborted) return;
    await Promise.race([
      subscriber.waitForError().then((error) => {
        throw error;
      }),
      new Promise<void>((resolve) =>
        shutdown.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      ),
    ]);
  } catch (error) {
    await shutdown.run(error);
    throw error;
  } finally {
    await shutdown.run();
  }
}

if (process.env.NODE_ENV !== 'test') {
  installWorkerProcessHandlers(loggerFor('digest-worker'));
  void runDigestWorker().catch((error: unknown) => {
    loggerFor('digest-worker').error(
      'digest worker stopped',
      safeErrorMeta(error),
    );
    process.exitCode = 1;
  });
}
