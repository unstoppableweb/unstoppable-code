/**
 * Who consumes and sweeps each channel's jobs (CAN-9039). The Slack worker
 * hosts Telegram and the personal webhook on the shared
 * `MESSAGING_CHANNEL_*` subscriptions; the Discord worker hosts Discord on
 * Discord's own subscriptions, through the same channel host
 * (`channel-consumers.ts`). Each process opens only its own subscriptions,
 * so no subscription has two kinds of consumer; each sweep claims only its
 * own channels' rows and republishes them to their own topic, in several
 * passes while rows remain; and every hosted channel gets its own share of
 * the sweep budget, so a busy channel never skips another's claim. A break
 * leaves one channel's jobs on a subscription nobody handles, republishes
 * them to another channel's topic, or strands deferred rows until they are
 * abandoned.
 */
import { tmpdir } from 'node:os';
import path from 'node:path';

interface SweepCall {
  readonly channel: string;
  readonly budgetMs: number;
}

const mockOpened: string[] = [];
const mockMessageHandlers = new Map<string, (message: unknown) => void>();
const mockSweepCalls: SweepCall[] = [];
let mockSweepAnswer: (call: SweepCall) => { hasMore: boolean } = () => ({
  hasMore: false,
});
const mockSharedPublishes: unknown[] = [];
const mockDiscordPublishes: unknown[] = [];
const mockShutdown: { trigger?: () => Promise<void> } = {};

function mockWorkers(name: string): Record<string, jest.Mock> {
  return {
    handleDispatch: jest.fn(() => Promise.resolve('ack')),
    handleReply: jest.fn(() => Promise.resolve('ack')),
    receiveTrustedEvent: jest.fn(() => Promise.resolve('published')),
    receiveWebhook: jest.fn(() => Promise.resolve({ name })),
  };
}
const mockDiscordWorkers = mockWorkers('discord');

jest.mock('@google-cloud/pubsub', () => ({
  Duration: { from: (value: unknown): unknown => value },
  PubSub: class {
    subscription(name: string): unknown {
      mockOpened.push(name);
      return {
        on: (event: string, handler: (message: unknown) => void): void => {
          if (event === 'message') mockMessageHandlers.set(name, handler);
        },
        close: (): Promise<void> => Promise.resolve(),
      };
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

jest.mock('@/lib/logger', () => {
  const logger = {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: (): void => undefined,
    error: (): void => undefined,
  };
  return { loggerFor: (): typeof logger => logger };
});

jest.mock('../shutdown', () => ({
  readDurationMs: (_env: unknown, _name: string, fallback: number): number =>
    fallback,
  installWorkerProcessHandlers: (): void => undefined,
  createWorkerShutdown: (options: {
    stopAccepting: () => void;
    drain: () => Promise<unknown>[];
  }) => {
    const controller = new AbortController();
    let running: Promise<void> | undefined;
    const run = (): Promise<void> => {
      running ??= (async (): Promise<void> => {
        options.stopAccepting();
        controller.abort();
        await Promise.allSettled(options.drain());
      })();
      return running;
    };
    mockShutdown.trigger = run;
    return { signal: controller.signal, onSignal: (): void => void run(), run };
  },
}));

jest.mock('@/lib/messaging-channels/core/sweep', () => ({
  sweepChannelEvents: async (
    deps: { publish: (event: unknown) => Promise<unknown> },
    options: { channel: string; budgetMs?: number },
  ) => {
    const call = {
      channel: options.channel,
      budgetMs: options.budgetMs ?? Number.POSITIVE_INFINITY,
    };
    mockSweepCalls.push(call);
    await deps.publish({
      key: { channel: options.channel, realm: 'realm', eventKey: 'pending' },
      eventType: 'mention',
    });
    return {
      abandoned: 0,
      republished: 1,
      cleared: 0,
      deleted: 0,
      noticesPruned: 0,
      ...mockSweepAnswer(call),
    };
  },
}));
jest.mock('@/lib/messaging-channels/stores/prisma-channel-stores', () => ({
  PRISMA_CHANNEL_EVENT_STORE: {},
}));

// The Slack worker's channels.
jest.mock('@/lib/telegram/runtime', () => ({
  createTelegramWorkers: (): unknown => mockWorkers('telegram'),
}));
jest.mock('@/lib/messaging-channels/webhook/hosting', () => ({
  createWebhookWorkers: (): unknown => mockWorkers('webhook'),
  runWebhookTick: (): Promise<void> => Promise.resolve(),
}));
jest.mock('@/lib/messaging-channels/runtime/jobs', () => ({
  parseChannelDispatchJob: (): null => null,
  parseChannelReplyJob: (): null => null,
  publishChannelDispatchJob: (job: unknown): Promise<unknown> => {
    mockSharedPublishes.push(job);
    return Promise.resolve({ status: 'published' });
  },
  isChannelDispatchPublishingEnabled: (): boolean => true,
  parseWorkflowWebhookWakeJob: (
    data: string,
    attributes: Readonly<Record<string, string>>,
  ): unknown =>
    attributes.jobKind === 'workflow_webhook_wake' ? JSON.parse(data) : null,
}));
const mockWorkflowWakes: string[] = [];
jest.mock('@/lib/workflow-webhooks/hosting', () => ({
  createWorkflowWebhookHost: (): unknown => ({
    tick: (): Promise<void> => Promise.resolve(),
    deliver: (): Promise<void> => Promise.resolve(),
    wake: (bindingId: string): Promise<void> => {
      mockWorkflowWakes.push(bindingId);
      return Promise.resolve();
    },
  }),
}));

// The Discord worker's own modules.
jest.mock('@/lib/discord/job-publisher', () => ({
  parseDiscordDispatchJob: (data: string): unknown => {
    const body: unknown = JSON.parse(data);
    return typeof body === 'object' &&
      body !== null &&
      Reflect.get(body, 'channel') === 'discord'
      ? { ...body, eventType: 'mention' }
      : null;
  },
  parseDiscordReplyJob: (): null => null,
  publishDiscordDispatchJob: (job: unknown): Promise<unknown> => {
    mockDiscordPublishes.push(job);
    return Promise.resolve({ status: 'published' });
  },
  isDiscordPublishingEnabled: (): boolean => true,
}));
jest.mock('@/lib/discord/config', () => ({
  readDiscordConfig: () => ({
    applicationId: 'app-1',
    publicKey: {},
    botToken: 'bot-token',
    clientSecret: 'client-secret',
  }),
}));
jest.mock('@/lib/discord/workers', () => ({
  createDiscordWorkers: (): unknown => mockDiscordWorkers,
}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  createSlackWorkerSessionPool: () => ({
    closeAll: (): void => undefined,
    drain: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('@/lib/discord/gateway/gateway-client', () => ({
  DiscordGatewayClient: class {
    start(): Promise<void> {
      return new Promise<void>(() => undefined);
    }
    stop(): Promise<void> {
      return Promise.resolve();
    }
  },
}));
jest.mock('@/lib/discord/gateway/ingest', () => ({
  createDiscordGatewayHandler: () => (): void => undefined,
}));
jest.mock('@/lib/discord/gateway/session-store', () => ({
  createPrismaDiscordGatewaySessionStore: (): unknown => ({}),
}));
jest.mock('@/lib/discord/guild-installs', () => ({
  PRISMA_DISCORD_GUILD_INSTALL_STORE: {},
}));
jest.mock('@/lib/messaging-channels/adapters/discord/gateway-events', () => ({
  DISCORD_GATEWAY_INTENTS: 0,
}));
jest.mock('@/lib/messaging-channels/adapters/discord/rest', () => ({
  discordRest: (): Promise<unknown> => Promise.resolve({ ok: false }),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: { $disconnect: (): Promise<void> => Promise.resolve() },
}));
jest.mock('@/lib/feature-flags/server', () => ({
  closeLaunchDarklyServerClient: (): Promise<void> => Promise.resolve(),
}));

import {
  CHANNEL_SWEEP_BUDGET_MS,
  createChannelSweep,
  loadChannelConsumers,
  type HostedChannel,
} from '../channel-consumers';
import { runDiscordWorker } from '../discord-worker';

/** Every setting both workers read; each must use only its own. */
const ENV = {
  GOOGLE_CLOUD_PROJECT: 'project',
  DATABASE_URL: 'postgres://db',
  DEVICE_RELAY_URL: 'wss://relay',
  MESSAGING_CHANNEL_DISPATCH_PUBSUB_SUBSCRIPTION: 'shared-dispatch',
  MESSAGING_CHANNEL_REPLY_PUBSUB_SUBSCRIPTION: 'shared-reply',
  MESSAGING_CHANNEL_REPLY_PUBSUB_TOPIC: 'shared-reply-topic',
  DISCORD_APPLICATION_ID: 'app-1',
  DISCORD_PUBLIC_KEY: 'key',
  DISCORD_BOT_TOKEN: 'bot-token',
  DISCORD_CLIENT_SECRET: 'client-secret',
  DISCORD_DISPATCH_PUBSUB_SUBSCRIPTION: 'discord-dispatch',
  DISCORD_REPLY_PUBSUB_SUBSCRIPTION: 'discord-reply',
};

const LOGGER = {
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

const POOL = {
  closeAll: (): void => undefined,
  drain: (): Promise<void> => Promise.resolve(),
};

beforeEach(() => {
  jest.useFakeTimers();
  mockOpened.length = 0;
  mockMessageHandlers.clear();
  mockSweepCalls.length = 0;
  mockSharedPublishes.length = 0;
  mockDiscordPublishes.length = 0;
  mockSweepAnswer = () => ({ hasMore: false });
  mockDiscordWorkers.handleDispatch?.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("the Slack worker's channel host", () => {
  it('consumes and sweeps Telegram and the webhook, never Discord', async () => {
    const consumers = await loadChannelConsumers(ENV, LOGGER, () =>
      Promise.resolve(POOL as never),
    );
    if (consumers === undefined) throw new Error('No channel consumers.');
    expect([...consumers.registry.keys()].sort()).toEqual([
      'telegram',
      'webhook',
    ]);
    expect(consumers.dispatchSubscription).toBe('shared-dispatch');
    expect(consumers.replySubscription).toBe('shared-reply');
    consumers.sweep.start();
    await jest.advanceTimersByTimeAsync(0);
    await consumers.sweep.inFlight();
    consumers.sweep.stop();
    expect(mockSweepCalls.map((call) => call.channel).sort()).toEqual([
      'telegram',
      'webhook',
    ]);
    expect(mockSharedPublishes).toHaveLength(2);
    expect(mockDiscordPublishes).toHaveLength(0);
    // Workflow webhook wakes ride the shared dispatch topic, by their own
    // attribute; a channel job never reads as one.
    const wake = consumers.dispatchJobs?.parse(
      JSON.stringify({ bindingId: 'b1' }),
      { jobKind: 'workflow_webhook_wake' },
    );
    expect(wake).toEqual({ bindingId: 'b1' });
    expect(consumers.dispatchJobs?.parse('{}', {})).toBeNull();
    if (wake)
      await consumers.dispatchJobs?.handle(wake, new AbortController().signal);
    expect(mockWorkflowWakes).toEqual(['b1']);
  });

  it('gives each hosted channel its own sweep budget', async () => {
    // The first channel uses up more than a whole run's budget.
    mockSweepAnswer = (call) => {
      if (call.channel === 'telegram') jest.setSystemTime(Date.now() + 45_000);
      return { hasMore: false };
    };
    const consumers = await loadChannelConsumers(ENV, LOGGER, () =>
      Promise.resolve(POOL as never),
    );
    if (consumers === undefined) throw new Error('No channel consumers.');
    consumers.sweep.start();
    await jest.advanceTimersByTimeAsync(0);
    await consumers.sweep.inFlight();
    consumers.sweep.stop();
    const webhook = mockSweepCalls.find((call) => call.channel === 'webhook');
    // Its own half of the run's budget, less the fake clock's drift.
    expect(webhook?.budgetMs).toBeGreaterThanOrEqual(
      CHANNEL_SWEEP_BUDGET_MS / 2 - 1_000,
    );
  });
});

describe('each channel on a host', () => {
  it('is swept even when the channel before it fails', async () => {
    mockSweepAnswer = (call) => {
      if (call.channel === 'telegram') throw new Error('database unreachable');
      return { hasMore: false };
    };
    const consumers = await loadChannelConsumers(ENV, LOGGER, () =>
      Promise.resolve(POOL as never),
    );
    if (consumers === undefined) throw new Error('No channel consumers.');
    consumers.sweep.start();
    await jest.advanceTimersByTimeAsync(0);
    await consumers.sweep.inFlight();
    consumers.sweep.stop();
    expect(mockSweepCalls.map((call) => call.channel)).toEqual([
      'telegram',
      'webhook',
    ]);
  });

  it("keeps a share above the core's claim threshold however many channels a host has", async () => {
    const channels: HostedChannel[] = (
      ['telegram', 'webhook', 'discord', 'slack', 'test', 'telegram'] as const
    ).map((id) => ({
      id,
      workers: mockWorkers(id) as never,
      republish: () => Promise.resolve({ status: 'published' } as never),
      isPublishingEnabled: () => true,
    }));
    const sweep = createChannelSweep(LOGGER, channels);
    sweep.start();
    await jest.advanceTimersByTimeAsync(0);
    await sweep.inFlight();
    sweep.stop();
    expect(mockSweepCalls).toHaveLength(6);
    // The core claims only while 10 seconds of its budget remain.
    for (const call of mockSweepCalls)
      expect(call.budgetMs).toBeGreaterThan(10_000);
  });
});

describe('the Discord worker', () => {
  /** Starts the worker; `running` settles when it has shut down. */
  async function startDiscordWorker(): Promise<{
    readonly running: Promise<void>;
  }> {
    const running = runDiscordWorker({
      env: { ...ENV, NODE_ENV: 'test' },
      prepareEnv: (): void => undefined,
      heartbeatFile: path.join(tmpdir(), `channel-hosting-${process.pid}`),
      logger: {
        debug: (): void => undefined,
        info: (): void => undefined,
        warn: (): void => undefined,
        error: (): void => undefined,
      } as never,
    });
    // Its first sweep run comes within the first minute.
    await jest.advanceTimersByTimeAsync(61_000);
    return { running };
  }

  async function stop({
    running,
  }: {
    readonly running: Promise<void>;
  }): Promise<void> {
    // Draining may wait on the subscribers' own timers.
    const stopping = mockShutdown.trigger?.();
    await jest.advanceTimersByTimeAsync(120_000);
    await stopping;
    await running;
  }

  it("opens only Discord's own subscriptions", async () => {
    const worker = await startDiscordWorker();
    expect(mockOpened.sort()).toEqual(['discord-dispatch', 'discord-reply']);
    await stop(worker);
  });

  it("sweeps only Discord's rows, to Discord's topic, in several passes", async () => {
    let passes = 0;
    mockSweepAnswer = () => {
      passes += 1;
      return { hasMore: passes < 3 };
    };
    const worker = await startDiscordWorker();
    expect(mockSweepCalls.length).toBeGreaterThanOrEqual(3);
    expect(new Set(mockSweepCalls.map((call) => call.channel))).toEqual(
      new Set(['discord']),
    );
    expect(mockDiscordPublishes.length).toBe(mockSweepCalls.length);
    expect(mockSharedPublishes).toHaveLength(0);
    await stop(worker);
  });

  it("hands a job on Discord's subscription to Discord's workers", async () => {
    const worker = await startDiscordWorker();
    const deliver = mockMessageHandlers.get('discord-dispatch');
    if (deliver === undefined) throw new Error('Dispatch never subscribed.');
    const ack = jest.fn(() => Promise.resolve());
    deliver({
      id: 'm-1',
      data: Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          channel: 'discord',
          realm: 'guild-1',
          eventKey: 'event-1',
        }),
      ),
      attributes: { eventType: 'mention' },
      deliveryAttempt: 1,
      ackWithResponse: ack,
      nack: jest.fn(),
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(mockDiscordWorkers.handleDispatch).toHaveBeenCalledTimes(1);
    expect(mockDiscordWorkers.handleDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'discord', eventKey: 'event-1' }),
      expect.anything(),
    );
    await stop(worker);
  });
});
