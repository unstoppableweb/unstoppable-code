/**
 * The channel-table consumers (CAN-9005): the dispatch and reply
 * subscribers and the sweeper for every channel on the channel-neutral
 * tables, and the one place a hosting process registers its channels
 * (CAN-9039). Two processes host them, each over its own subscriptions:
 *
 * - The Slack bot worker (`slack-worker.ts`) hosts Telegram and the personal
 *   webhook (CAN-9006) on the shared `MESSAGING_CHANNEL_{DISPATCH,REPLY}`
 *   subscriptions (`loadChannelConsumers`).
 * - The Discord worker (`discord-worker.ts`) hosts Discord on Discord's own
 *   `DISCORD_{DISPATCH,REPLY}` subscriptions (`loadDiscordChannelConsumers`),
 *   beside the gateway only it can hold (CAN-9007).
 *
 * A host registers each channel once ({@link HostedChannel}): its workers,
 * and how its deferred rows are republished. Its registry and its sweep list
 * both come from that one list, so a channel can't be consumed without being
 * swept, or swept to another channel's topic. Each job names its channel,
 * and a job for a channel this process has no workers for is nacked, never
 * handled by another channel's. Slack's own consumers are unchanged and
 * don't depend on any of this.
 *
 * The sweeper runs in each host, once a minute while its consumers run,
 * rather than as a CronJob: it republishes rows whose publish at ingress was
 * deferred, clears message text after 24 hours, deletes rows after 7 days and
 * prunes setup notices, through the core's `sweepChannelEvents`. It claims
 * only its own channels' rows, each channel in up to several passes within
 * its own share of the budget, so one busy channel never skips another's
 * claim. Every replica runs it; the core's claim lease keeps two from
 * republishing one row at once, and a duplicate job is harmless (the
 * dispatch claim runs a row once). Beside it, each channel's own periodic
 * work runs every few seconds: the webhook's signed callbacks and its answer
 * retention (CAN-9006).
 */
import { safeErrorMeta } from '@canopy/backend-logging';
import {
  AsyncSubscriber,
  type IncomingMessage,
  type MessageContext,
  type PublishResult,
  type SubscriptionHandle,
  type TransportLogger,
} from '@canopy/pubsub';
import type { WebLogger } from '@/lib/logger';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import type { ChannelWorkers } from '@/lib/messaging-channels/core/channel-workers';
import type { ChannelId } from '@/lib/messaging-channels/core/contract';
import type { ChannelEventKey } from '@/lib/messaging-channels/core/ids';
import type {
  ChannelDispatchJobBody,
  ChannelReplyJobBody,
} from '@/lib/messaging-channels/core/ingress';
import type { WorkflowWebhookWakeJob } from '@/lib/messaging-channels/runtime/jobs';

type Env = Record<string, string | undefined>;
type Logger = Pick<WebLogger, 'info' | 'warn' | 'error'>;

/** What the channel consumers need to start. */
const CHANNEL_REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'MESSAGING_CHANNEL_DISPATCH_PUBSUB_SUBSCRIPTION',
  'MESSAGING_CHANNEL_REPLY_PUBSUB_SUBSCRIPTION',
  'MESSAGING_CHANNEL_REPLY_PUBSUB_TOPIC',
  'DATABASE_URL',
  'DEVICE_RELAY_URL',
] as const;

/** Names (never values) of the channel consumers' missing settings. */
export function missingChannelSettings(env: Env): string[] {
  return CHANNEL_REQUIRED_SETTINGS.filter(
    (name) => (env[name]?.trim() ?? '') === '',
  );
}

/** Dispatch handlers at once, as for Slack. */
export const CHANNEL_DISPATCH_MAX_MESSAGES = 4;
export const CHANNEL_DISPATCH_MAX_EXTENSION_MS = 180_000;
/** Reply handlers at once, as for Slack. */
export const CHANNEL_REPLY_MAX_MESSAGES = 8;
export const CHANNEL_REPLY_MAX_EXTENSION_MS = 240_000;
/** How often the sweeper runs while the consumers run. */
export const CHANNEL_SWEEP_INTERVAL_MS = 60_000;
/** How often each channel's own periodic work runs (webhook callbacks). */
export const CHANNEL_TICK_INTERVAL_MS = 5_000;
/** Claims per channel per run, while a pass leaves more to claim. */
export const CHANNEL_SWEEP_MAX_PASSES = 5;
/** One run's budget, shared out evenly: each channel gets its own part. */
export const CHANNEL_SWEEP_BUDGET_MS = 40_000;
/**
 * The least a channel's part may be: the core claims only while
 * `CHANNEL_SWEEP_CLAIM_BUDGET_MS` (10 s) remains, after its retention work.
 * A host with many channels gives each at least this, and its run may then
 * outlast a minute; the next run waits for it (one run at a time).
 */
export const CHANNEL_SWEEP_MIN_CHANNEL_BUDGET_MS = 15_000;

/** Opens one subscription with the worker's flow control. */
export type OpenChannelSubscription = (input: {
  readonly name: string;
  readonly maxMessages: number;
  readonly maxExtensionMs: number;
}) => SubscriptionHandle;

/** Every loaded channel's workers, by channel id. */
export type ChannelWorkerRegistry = ReadonlyMap<string, ChannelWorkers>;

/**
 * One channel a host consumes and sweeps, registered once: its workers, and
 * how a deferred row's dispatch job is republished to the channel's own
 * topic.
 */
export interface HostedChannel {
  readonly id: ChannelId;
  readonly workers: ChannelWorkers;
  republish(job: ChannelDispatchJobBody): Promise<PublishResult>;
  /** Whether that topic's publishes reach Pub/Sub; the sweep skips when not. */
  isPublishingEnabled(): boolean;
  /** The ids the sweep logs for a row; the channel and realm unless given. */
  logIds?(key: ChannelEventKey): Record<string, unknown>;
}

/** The registry the subscribers read, from the host's one channel list. */
export function channelRegistry(
  channels: readonly HostedChannel[],
): ChannelWorkerRegistry {
  return new Map(channels.map((channel) => [channel.id, channel.workers]));
}

/**
 * A typed job that shares the dispatch topic without being a channel event:
 * today the workflow webhook's wake signal. `parse` claims a message by its
 * own attribute and returns null for anything else.
 */
export interface DispatchTopicJobs<J> {
  parse(data: string, attributes: Readonly<Record<string, string>>): J | null;
  handle(job: J, signal: AbortSignal): Promise<void>;
}

type DispatchDelivery<J> =
  | ChannelDispatchJobBody
  | null
  | { readonly typed: J };

function isTyped<J>(
  delivery: DispatchDelivery<J>,
): delivery is { readonly typed: J } {
  return delivery !== null && 'typed' in delivery;
}

/** The dispatch subscription's consumer over each channel's workers. */
export class ChannelDispatchSubscriber<J = never> extends AsyncSubscriber<
  DispatchDelivery<J>
> {
  protected readonly subscriptionName: string;
  protected readonly enabled = true;
  protected readonly logger: TransportLogger;
  protected override readonly maxConcurrentMessages =
    CHANNEL_DISPATCH_MAX_MESSAGES;

  constructor(
    subscriptionName: string,
    logger: TransportLogger,
    private readonly open: OpenChannelSubscription,
    private readonly registry: ChannelWorkerRegistry,
    private readonly parse: (
      data: string,
      attributes: Readonly<Record<string, string>>,
    ) => ChannelDispatchJobBody | null,
    private readonly typedJobs?: DispatchTopicJobs<J>,
  ) {
    super();
    this.subscriptionName = subscriptionName;
    this.logger = logger;
  }

  protected createSubscription(): Promise<SubscriptionHandle> {
    return Promise.resolve(
      this.open({
        name: this.subscriptionName,
        maxMessages: this.flowControl().maxMessages,
        maxExtensionMs: CHANNEL_DISPATCH_MAX_EXTENSION_MS,
      }),
    );
  }

  /** Every message reaches `handle`, which acks a malformed one. */
  protected acceptsMessage(): boolean {
    return true;
  }

  protected decode(message: IncomingMessage): DispatchDelivery<J> {
    const data = message.data.toString('utf8');
    const typed = this.typedJobs?.parse(data, message.attributes) ?? null;
    if (typed !== null) return { typed };
    return this.parse(data, message.attributes);
  }

  protected async handle(
    delivery: DispatchDelivery<J>,
    context: MessageContext,
  ): Promise<void> {
    if (isTyped(delivery)) {
      // A wake only signals; the queue state is in the database and the
      // sweep recovers a lost one, so it is acked whatever happens.
      await this.typedJobs
        ?.handle(delivery.typed, context.signal)
        .catch(() => undefined);
      return;
    }
    const job = delivery;
    // A channel this process has no workers for (its configuration is
    // missing here) waits for a process that has them, never dropped.
    if (job !== null && !this.registry.has(job.channel)) {
      context.nack();
      return;
    }
    const workers =
      job === null
        ? firstWorkers(this.registry)
        : this.registry.get(job.channel);
    if (workers === undefined) return;
    // A malformed job (null) is acked by the core.
    const result = await workers.handleDispatch(job, {
      deliveryAttempt: context.deliveryAttempt,
      signal: context.signal,
    });
    if (result === 'nack') context.nack();
  }
}

interface ChannelReplyDelivery {
  readonly job: ChannelReplyJobBody | null;
  readonly deliveryAttempt: number | undefined;
}

/** The reply subscription's consumer over each channel's workers. */
export class ChannelReplySubscriber extends AsyncSubscriber<ChannelReplyDelivery> {
  protected readonly subscriptionName: string;
  protected readonly enabled = true;
  protected readonly logger: TransportLogger;
  protected override readonly maxConcurrentMessages =
    CHANNEL_REPLY_MAX_MESSAGES;

  constructor(
    subscriptionName: string,
    logger: TransportLogger,
    private readonly open: OpenChannelSubscription,
    private readonly registry: ChannelWorkerRegistry,
    private readonly parse: (data: string) => ChannelReplyJobBody | null,
  ) {
    super();
    this.subscriptionName = subscriptionName;
    this.logger = logger;
  }

  protected createSubscription(): Promise<SubscriptionHandle> {
    return Promise.resolve(
      this.open({
        name: this.subscriptionName,
        maxMessages: this.flowControl().maxMessages,
        maxExtensionMs: CHANNEL_REPLY_MAX_EXTENSION_MS,
      }),
    );
  }

  protected acceptsMessage(): boolean {
    return true;
  }

  /** The subscriber defaults a missing attempt to 1, so keep the raw value. */
  protected decode(message: IncomingMessage): ChannelReplyDelivery {
    return {
      job: this.parse(message.data.toString('utf8')),
      deliveryAttempt: message.deliveryAttempt,
    };
  }

  protected async handle(
    delivery: ChannelReplyDelivery,
    context: MessageContext,
  ): Promise<void> {
    const { job } = delivery;
    if (job !== null && !this.registry.has(job.channel)) {
      context.nack();
      return;
    }
    const workers =
      job === null
        ? firstWorkers(this.registry)
        : this.registry.get(job.channel);
    if (workers === undefined) return;
    const result = await workers.handleReply(job, {
      deliveryAttempt: delivery.deliveryAttempt,
      signal: context.signal,
    });
    if (result === 'nack') context.nack();
  }
}

/** Any loaded channel's workers, to ack a malformed job. */
function firstWorkers(registry: ChannelWorkerRegistry): ChannelWorkers {
  const first = registry.values().next();
  if (first.done === true)
    throw new Error('Channel consumers started with no channel');
  return first.value;
}

export interface LoadedChannelConsumers {
  readonly channels: readonly HostedChannel[];
  readonly registry: ChannelWorkerRegistry;
  readonly dispatchSubscription: string;
  readonly replySubscription: string;
  readonly parseDispatch: (
    data: string,
    attributes: Readonly<Record<string, string>>,
  ) => ChannelDispatchJobBody | null;
  readonly parseReply: (data: string) => ChannelReplyJobBody | null;
  readonly sweep: ChannelSweep;
  /** Typed jobs on the dispatch topic (the workflow webhook's wakes). */
  readonly dispatchJobs?: DispatchTopicJobs<WorkflowWebhookWakeJob>;
}

/** A channel's own periodic work; never throws. */
export type ChannelTick = () => Promise<void>;

/** The log events a host's sweep writes. */
export interface ChannelSweepEvents {
  readonly swept: string;
  readonly failed: string;
}

const SHARED_SWEEP_EVENTS: ChannelSweepEvents = {
  swept: 'slack_worker.channel_sweep',
  failed: 'slack_worker.channel_sweep_failed',
};

/**
 * A host's consumers over its channels, registered once: the registry and
 * the sweep list both come from `channels`.
 */
export function hostChannelConsumers(input: {
  readonly channels: readonly HostedChannel[];
  readonly dispatchSubscription: string;
  readonly replySubscription: string;
  readonly parseDispatch: LoadedChannelConsumers['parseDispatch'];
  readonly parseReply: LoadedChannelConsumers['parseReply'];
  readonly logger: Logger;
  readonly ticks?: readonly ChannelTick[];
  readonly sweepEvents?: ChannelSweepEvents;
}): LoadedChannelConsumers {
  return {
    channels: input.channels,
    registry: channelRegistry(input.channels),
    dispatchSubscription: input.dispatchSubscription,
    replySubscription: input.replySubscription,
    parseDispatch: input.parseDispatch,
    parseReply: input.parseReply,
    sweep: createChannelSweep(
      input.logger,
      input.channels,
      input.ticks ?? [],
      input.sweepEvents ?? SHARED_SWEEP_EVENTS,
    ),
  };
}

/**
 * The Slack worker's channels over the shared session `pool`: Telegram when
 * configured, and the personal webhook, on the shared subscriptions. Or
 * undefined (logged) when the consumers can't start.
 */
export async function loadChannelConsumers(
  env: Env,
  logger: Logger,
  loadPool: () => Promise<HostedSessionPool | undefined>,
): Promise<LoadedChannelConsumers | undefined> {
  const missing = missingChannelSettings(env);
  if (missing.length > 0) {
    logger.info('slack_worker.channel_idle', { missing });
    return undefined;
  }
  try {
    const [{ createTelegramWorkers }, webhook, jobs] = await Promise.all([
      import('@/lib/telegram/runtime'),
      import('@/lib/messaging-channels/webhook/hosting'),
      import('@/lib/messaging-channels/runtime/jobs'),
    ]);
    const pool = await loadPool();
    if (pool === undefined) return undefined;
    // Both republish to the shared dispatch topic these subscriptions read.
    const shared = (id: ChannelId, workers: ChannelWorkers): HostedChannel => ({
      id,
      workers,
      republish: (job) => jobs.publishChannelDispatchJob(job),
      isPublishingEnabled: () => jobs.isChannelDispatchPublishingEnabled(),
    });
    const channels: HostedChannel[] = [];
    const telegram = createTelegramWorkers(pool);
    if (telegram !== null) channels.push(shared('telegram', telegram));
    // The personal webhook (CAN-9006) needs no configuration of its own;
    // its flag gates each token's messages.
    channels.push(shared('webhook', webhook.createWebhookWorkers(pool)));
    // Workflow webhooks ride the same process and topics: their queue
    // advances on wake jobs and on the webhook tick, over this pool.
    const workflows = await import('@/lib/workflow-webhooks/hosting');
    const workflowHost = workflows.createWorkflowWebhookHost(pool, logger);
    return {
      ...hostChannelConsumers({
        channels,
        dispatchSubscription:
          env.MESSAGING_CHANNEL_DISPATCH_PUBSUB_SUBSCRIPTION?.trim() ?? '',
        replySubscription:
          env.MESSAGING_CHANNEL_REPLY_PUBSUB_SUBSCRIPTION?.trim() ?? '',
        parseDispatch: jobs.parseChannelDispatchJob,
        parseReply: jobs.parseChannelReplyJob,
        logger,
        ticks: [
          () => webhook.runWebhookTick(logger),
          () => workflowHost.tick(),
          () => workflowHost.deliver(),
        ],
      }),
      dispatchJobs: {
        parse: jobs.parseWorkflowWebhookWakeJob,
        handle: (job) => workflowHost.wake(job.bindingId),
      },
    };
  } catch (error) {
    logger.error('slack_worker.channel_load_failed', safeErrorMeta(error));
    return undefined;
  }
}

/** What Discord's host needs from its job module (`lib/discord/job-publisher`). */
export interface DiscordChannelJobs {
  parseDiscordDispatchJob(
    data: string,
    attributes?: Readonly<Record<string, string>>,
  ): ChannelDispatchJobBody | null;
  parseDiscordReplyJob(data: string): ChannelReplyJobBody | null;
  publishDiscordDispatchJob(
    job: ChannelDispatchJobBody,
  ): Promise<PublishResult>;
  isDiscordPublishingEnabled(role: 'dispatch' | 'reply'): boolean;
}

/**
 * The Discord worker's one channel (CAN-9007, hosted here since CAN-9039):
 * Discord's workers on Discord's own subscriptions, republishing to
 * Discord's own topic. A subscription that isn't set is empty, and the
 * worker leaves that consumer idle. It never reads the shared
 * subscriptions, whose jobs it has no workers for.
 */
export function loadDiscordChannelConsumers(
  env: Env,
  logger: Logger,
  workers: ChannelWorkers,
  jobs: DiscordChannelJobs,
): LoadedChannelConsumers {
  return hostChannelConsumers({
    channels: [
      {
        id: 'discord',
        workers,
        republish: (job) => jobs.publishDiscordDispatchJob(job),
        isPublishingEnabled: () => jobs.isDiscordPublishingEnabled('dispatch'),
        // As Discord's own sweeper logged: the channel, never a server id.
        logIds: (key) => ({ channel: key.channel }),
      },
    ],
    dispatchSubscription:
      env.DISCORD_DISPATCH_PUBSUB_SUBSCRIPTION?.trim() ?? '',
    replySubscription: env.DISCORD_REPLY_PUBSUB_SUBSCRIPTION?.trim() ?? '',
    parseDispatch: (data, attributes) =>
      jobs.parseDiscordDispatchJob(data, attributes),
    parseReply: (data) => jobs.parseDiscordReplyJob(data),
    logger,
    sweepEvents: {
      swept: 'discord_worker.swept',
      failed: 'discord_worker.sweep_failed',
    },
  });
}

export interface ChannelSweep {
  start(): void;
  stop(): void;
  inFlight(): Promise<void> | undefined;
}

/**
 * The channel-table sweeper on a timer, over the host's own channels' rows
 * only, and each channel's own `ticks` on a faster one; one run of each at
 * a time, each tick on its own, so a slow tick (the workflow webhook pass
 * waiting on computers) never delays another (message webhook delivery). Each channel gets its own share of the run's budget, starting when
 * its turn comes, and claims in up to several passes while rows remain.
 */
export function createChannelSweep(
  logger: Logger,
  channels: readonly HostedChannel[],
  ticks: readonly ChannelTick[] = [],
  events: ChannelSweepEvents = SHARED_SWEEP_EVENTS,
): ChannelSweep {
  let timer: ReturnType<typeof setInterval> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  const ticking: (Promise<void> | undefined)[] = ticks.map(() => undefined);
  let stopped = false;
  const channelBudgetMs = Math.max(
    CHANNEL_SWEEP_MIN_CHANNEL_BUDGET_MS,
    Math.floor(CHANNEL_SWEEP_BUDGET_MS / Math.max(1, channels.length)),
  );

  const run = async (): Promise<void> => {
    const [{ sweepChannelEvents }, { PRISMA_CHANNEL_EVENT_STORE }] =
      await Promise.all([
        import('@/lib/messaging-channels/core/sweep'),
        import('@/lib/messaging-channels/stores/prisma-channel-stores'),
      ]);
    for (const channel of channels) {
      // One channel's failure never skips the channels after it.
      try {
        const deadline = Date.now() + channelBudgetMs;
        for (
          let pass = 0;
          pass < CHANNEL_SWEEP_MAX_PASSES && !stopped && Date.now() < deadline;
          pass += 1
        ) {
          const result = await sweepChannelEvents(
            {
              store: PRISMA_CHANNEL_EVENT_STORE,
              publish: (event) =>
                channel.republish({
                  schemaVersion: 1,
                  ...event.key,
                  eventType: event.eventType,
                }),
              isPublishingEnabled: () =>
                Promise.resolve(channel.isPublishingEnabled()),
              logger,
              logIds: (key) =>
                channel.logIds?.(key) ?? {
                  channel: key.channel,
                  realm: key.realm,
                },
            },
            {
              budgetMs: Math.max(1, deadline - Date.now()),
              channel: channel.id,
            },
          );
          if (
            result.abandoned + result.republished + result.cleared > 0 ||
            result.deleted + result.noticesPruned > 0
          )
            logger.info(events.swept, { ...result });
          if (!result.hasMore) break;
        }
      } catch (error) {
        // Name and code only: a Prisma message can quote ciphertext or ids.
        logger.error(events.failed, {
          channel: channel.id,
          ...safeErrorMeta(error),
        });
      }
    }
  };

  const tick = (): void => {
    if (stopped || running) return;
    running = run()
      .catch((error: unknown) => {
        // Name and code only: a Prisma message can quote ciphertext or ids.
        logger.error(events.failed, safeErrorMeta(error));
      })
      .finally(() => {
        running = undefined;
      });
  };

  const channelTick = (): void => {
    if (stopped) return;
    ticks.forEach((each, index) => {
      if (ticking[index] !== undefined) return;
      ticking[index] = each()
        .catch((error: unknown) => {
          logger.error(events.failed, safeErrorMeta(error));
        })
        .finally(() => {
          ticking[index] = undefined;
        });
    });
  };

  return {
    start: () => {
      if (timer !== undefined || stopped) return;
      timer = setInterval(tick, CHANNEL_SWEEP_INTERVAL_MS);
      if (ticks.length > 0)
        tickTimer = setInterval(channelTick, CHANNEL_TICK_INTERVAL_MS);
      tick();
      channelTick();
    },
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      if (tickTimer !== undefined) clearInterval(tickTimer);
      timer = undefined;
      tickTimer = undefined;
    },
    inFlight: () => {
      const pending = [running, ...ticking].filter(
        (each): each is Promise<void> => each !== undefined,
      );
      return pending.length === 0
        ? undefined
        : Promise.all(pending).then(() => undefined);
    },
  };
}
