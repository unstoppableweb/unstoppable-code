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
// `digestClaimLeaseMs()` accepts any positive integer, so both Pub/Sub bounds
// are enforced here rather than trusting the operator-tunable lease to land
// inside them.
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
    // Tie the message lease to the window in which the digest row's database
    // claim remains exclusive.
    //
    // This SHORTENS the client defaults rather than lengthening them: the
    // library already renews, with `maxExtensionTime` defaulting to 60m — four
    // times the 15m claim lease. The goal here is to bound redelivery near the
    // claim window instead of an hour past it, so do not "restore" the default
    // believing renewal is missing.
    //
    // The two windows bound redelivery rather than coincide with it: the
    // client stops extending at `maxExtensionTime`, but the last modAck has
    // already installed a deadline of up to `minAckDeadline`, so a wedged
    // worker's message can stay invisible for as long as the sum of the two
    // (~25m at the defaults) before redelivery.
    //
    // `minAckDeadline` is pinned at the ceiling deliberately, and the tradeoff
    // runs opposite to the obvious one. Left unset, the client starts near 10s
    // and adapts to observed ack latency, so a SIGKILLed worker's message
    // returns in seconds — but the DATABASE claim it abandoned is held for the
    // full `claimLeaseMs`, so `claimDigest` classifies the redelivery as
    // `busy` and NACKs it. Fast retries can still consume the delivery budget
    // before the lease expires; minute recovery is the authoritative backstop.
    // Pub/Sub caps an individual deadline at 600s, so this is the longest
    // invisibility the client can be asked for.
    //
    // It NARROWS that window rather than closing it, and only closes it for a
    // wedged-but-alive worker, where continued renewal plus the last installed
    // deadline carries redelivery past the claim. After a hard kill there are
    // no further modAcks, so the message returns when the last 600s deadline
    // lapses — still inside the default 15m claim — and is NACKed as `busy`
    // exactly as above. The 600s ceiling means that cannot be fixed here; a
    // claim lease at or under 10m would be the lever. The accepted cost of the
    // pin is the mirror case: a crash BEFORE the database claim is taken now
    // waits up to 10 minutes for redelivery instead of seconds. That is the
    // right trade for daily/weekly/monthly cadences.
    //
    // Correctness never rests on any of this: the claim token fences every
    // write, so a late redelivery cannot stomp a live holder.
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
      // `.catch()` is load-bearing, not defensive. `ackWithResponse()` rejects
      // with `AckError`, and an unhandled rejection terminates the process by
      // default — after the digest was generated and its email published,
      // abandoning every other in-flight message and bypassing
      // `runDigestWorker`'s drain so `pubsub.close()` never runs. The message
      // then redelivers. The sibling adapter at
      // `apps/email-worker/src/pubsub/google-pubsub-adapter.ts` does the same.
      void message.ackWithResponse().catch(() => {
        loggerFor('digest-worker').error('Pub/Sub acknowledgment failed', {
          messageId: message.id,
        });
      });
    },
    nack: () => message.nack(),
  };
}

/** How often an idle worker re-checks for a not-yet-provisioned subscription. */
const SUBSCRIPTION_REPROBE_MS = 60_000;

/**
 * A handle that delivers nothing until the configured subscription appears.
 *
 * Used when the subscription does not exist yet, so the pod stays healthy and
 * idle instead of crash-looping the whole release. It re-probes on an interval
 * and attaches for real once the subscription is provisioned, so the worker
 * self-heals rather than sitting green-but-idle until a human notices — which
 * matters because a typo'd `DIGEST_PUBSUB_SUBSCRIPTION` otherwise produces a
 * permanently silent pod with no recovery path.
 */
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
  // Deliberately NOT unref'd. While idle this timer is the only handle the
  // worker owns — signal listeners do not keep Node alive — so unref'ing it
  // left the process free to exit 0 the moment grpc-js let its subchannel go
  // idle, restarting the pod and the self-heal cycle with it. `close()` clears
  // the interval, so a ref'd timer costs nothing at shutdown.

  return {
    onMessage(handler) {
      messageHandler = handler;
    },
    onError(handler) {
      // An absent subscription is a configuration state, already logged at
      // error level — not a runtime fault to escalate through waitForError().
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

  /**
   * Bind the subscription, failing SOFT when it does not exist yet.
   *
   * This path is deliberately not gated by `canopy-digests-enabled` (only
   * `generateDigest` is), so enabling the worker before the paired
   * infrastructure change creates the topic/subscription and grants IAM used to
   * mean the subscription errored, `waitForError()` rejected, `runDigestWorker`
   * exited 1, and the pod entered CrashLoopBackOff at deploy time — a deploy
   * ordering hazard no feature flag could rescue.
   *
   * A missing subscription is a configuration state, not a crash: log it loudly
   * and idle so the rest of the release proceeds; the idle handle re-probes and
   * attaches on its own once the subscription is provisioned.
   */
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
      // A probe that REJECTS is idled too, not just one that answers "absent".
      //
      // `Subscription.exists()` maps only gRPC `NOT_FOUND (5)` to `false`;
      // every other status rejects. The status you get before the paired
      // infrastructure change grants the runtime service account
      // `pubsub.subscriptions.get` is `PERMISSION_DENIED (7)` — so falling
      // through to the normal subscribe path here reintroduced exactly the
      // deploy-ordering crash loop the idle path exists to prevent, in the
      // single most likely ordering: worker deployed, IAM not yet applied.
      //
      // Idling is the safer read for both cases. A genuine misconfiguration is
      // still loud — the idle handle logs at error level on every re-probe —
      // and it self-heals the moment the grant lands, whereas CrashLoopBackOff
      // needs a human to roll the pod.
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
      // Re-probe on an interval so the worker self-heals once infra lands,
      // rather than sitting green-but-idle until a human notices and rolls the
      // pod. Logged on every probe so a typo'd DIGEST_PUBSUB_SUBSCRIPTION stays
      // visible in the logs instead of appearing once at startup and vanishing.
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

  /**
   * Idle handle that re-probes until the subscription is both present AND
   * readable, then attaches on its own.
   *
   * Shared by the "absent" and "probe rejected" paths so the two cannot drift:
   * a rejected re-probe is swallowed by `idleSubscription` and simply retried,
   * which is what makes the permission-denied case recover without a restart.
   */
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

  /** Release in-flight messages for redelivery when a drain overruns. */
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

  /**
   * Memoized, unlike the base class's `stop()` which memoizes on its own.
   *
   * On SIGTERM two callers reach this override — `AsyncSubscriber`'s abort
   * listener and `runDigestWorker`'s `finally` — and while `super.stop()` is
   * shared, each invocation used to append its own `pubsub.close()`. That ran
   * `close()` twice concurrently on every graceful shutdown and logged a
   * spurious warn.
   */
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
      // Preserve the original stop error, but never call a failed close clean.
      if (failed) throw stopError;
    })();
    return this.closePromise;
  }
}

/** How long a shutdown may drain in-flight handlers before abandoning them. */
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
    // The controller owns this deadline. Its synchronous abort listener must
    // abandon before it reports timeout or begins closing shared resources.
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

/**
 * Liveness heartbeat, matching the sibling memory worker's contract
 * (`worker-deployment.yaml` stats `/tmp/heartbeat` and restarts the pod when it
 * goes stale).
 *
 * Written on a timer rather than per message: this worker is idle by design
 * most of the time — including the deliberate "subscription does not exist yet"
 * idle state — so message throughput is not a health signal, but a scheduled
 * timer that stops firing is.
 *
 * What this catches: a blocked event loop (the realistic one here is a
 * pathological regex or JSON scan over an oversized narrative), a deadlock, and
 * a process that is alive but no longer scheduling work. What it does NOT
 * catch: all flow-control slots parked on slow *network* calls, since the loop
 * stays responsive while nothing progresses. `handle()` now propagates the
 * subscriber `AbortSignal`, so shutdown cancels those calls; during normal
 * operation their digest-specific gateway budgets remain the progress bound.
 * Worth knowing before treating a green pod as proof of progress.
 */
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
    // Keep handlers through the final watchdog window: repeated signals must
    // remain idempotent. Signal listeners do not keep Node alive.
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
