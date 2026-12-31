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

const CHANNEL_REQUIRED_SETTINGS = [
  'GOOGLE_CLOUD_PROJECT',
  'MESSAGING_CHANNEL_DISPATCH_PUBSUB_SUBSCRIPTION',
  'MESSAGING_CHANNEL_REPLY_PUBSUB_SUBSCRIPTION',
  'MESSAGING_CHANNEL_REPLY_PUBSUB_TOPIC',
  'DATABASE_URL',
  'DEVICE_RELAY_URL',
] as const;

export function missingChannelSettings(env: Env): string[] {
  return CHANNEL_REQUIRED_SETTINGS.filter(
    (name) => (env[name]?.trim() ?? '') === '',
  );
}

export const CHANNEL_DISPATCH_MAX_MESSAGES = 4;
export const CHANNEL_DISPATCH_MAX_EXTENSION_MS = 180_000;
export const CHANNEL_REPLY_MAX_MESSAGES = 8;
export const CHANNEL_REPLY_MAX_EXTENSION_MS = 240_000;
export const CHANNEL_SWEEP_INTERVAL_MS = 60_000;
export const CHANNEL_TICK_INTERVAL_MS = 5_000;
export const CHANNEL_SWEEP_MAX_PASSES = 5;
export const CHANNEL_SWEEP_BUDGET_MS = 40_000;
export const CHANNEL_SWEEP_MIN_CHANNEL_BUDGET_MS = 15_000;

export type OpenChannelSubscription = (input: {
  readonly name: string;
  readonly maxMessages: number;
  readonly maxExtensionMs: number;
}) => SubscriptionHandle;

export type ChannelWorkerRegistry = ReadonlyMap<string, ChannelWorkers>;

export interface HostedChannel {
  readonly id: ChannelId;
  readonly workers: ChannelWorkers;
  republish(job: ChannelDispatchJobBody): Promise<PublishResult>;
  isPublishingEnabled(): boolean;
  logIds?(key: ChannelEventKey): Record<string, unknown>;
}

export function channelRegistry(
  channels: readonly HostedChannel[],
): ChannelWorkerRegistry {
  return new Map(channels.map((channel) => [channel.id, channel.workers]));
}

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
      await this.typedJobs
        ?.handle(delivery.typed, context.signal)
        .catch(() => undefined);
      return;
    }
    const job = delivery;
    if (job !== null && !this.registry.has(job.channel)) {
      context.nack();
      return;
    }
    const workers =
      job === null
        ? firstWorkers(this.registry)
        : this.registry.get(job.channel);
    if (workers === undefined) return;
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
  readonly dispatchJobs?: DispatchTopicJobs<WorkflowWebhookWakeJob>;
}

export type ChannelTick = () => Promise<void>;

export interface ChannelSweepEvents {
  readonly swept: string;
  readonly failed: string;
}

const SHARED_SWEEP_EVENTS: ChannelSweepEvents = {
  swept: 'slack_worker.channel_sweep',
  failed: 'slack_worker.channel_sweep_failed',
};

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
    const shared = (id: ChannelId, workers: ChannelWorkers): HostedChannel => ({
      id,
      workers,
      republish: (job) => jobs.publishChannelDispatchJob(job),
      isPublishingEnabled: () => jobs.isChannelDispatchPublishingEnabled(),
    });
    const channels: HostedChannel[] = [];
    const telegram = createTelegramWorkers(pool);
    if (telegram !== null) channels.push(shared('telegram', telegram));
    channels.push(shared('webhook', webhook.createWebhookWorkers(pool)));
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
