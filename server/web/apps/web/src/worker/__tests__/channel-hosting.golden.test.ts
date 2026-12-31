import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BackendLogger } from '@canopy/backend-logging';

interface SweepCall {
  readonly channel: string;
  readonly budgetMs: number;
}
type Deliver = (message: unknown) => void;

const mockWorld: {
  opened: Map<string, Deliver | undefined>;
  sweeps: SweepCall[];
  sweep: (call: SweepCall) => boolean;
  published: { shared: number; discord: number };
  wakes: string[];
  shutdown: () => Promise<void>;
} = {
  opened: new Map(),
  sweeps: [],
  sweep: () => false,
  published: { shared: 0, discord: 0 },
  wakes: [],
  shutdown: async () => undefined,
};
const mockNothing = async (): Promise<void> => undefined;
const mockWorkers = () => ({
  handleDispatch: jest.fn(async () => 'ack'),
  handleReply: jest.fn(async () => 'ack'),
  receiveTrustedEvent: jest.fn(),
  receiveWebhook: jest.fn(),
});
const mockDiscordWorkers = mockWorkers();
const mockLogger: BackendLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
  child: () => mockLogger,
};

jest.mock('@google-cloud/pubsub', () => ({
  Duration: { from: (value: unknown) => value },
  PubSub: class {
    close = mockNothing;
    subscription(name: string) {
      mockWorld.opened.set(name, undefined);
      return {
        on: (event: string, handler: Deliver): void => {
          if (event === 'message') mockWorld.opened.set(name, handler);
        },
        close: mockNothing,
      };
    }
  },
}));
jest.mock('@/lib/logger', () => ({ loggerFor: () => mockLogger }));
jest.mock('../shutdown', () => ({
  readDurationMs: (_env: unknown, _name: string, fallback: number) => fallback,
  installWorkerProcessHandlers: () => undefined,
  createWorkerShutdown: (options: {
    stopAccepting: () => void;
    drain: () => Promise<unknown>[];
  }) => {
    const controller = new AbortController();
    let running: Promise<void> | undefined;
    const run = (): Promise<void> => {
      running ??= (async () => {
        options.stopAccepting();
        controller.abort();
        await Promise.allSettled(options.drain());
      })();
      return running;
    };
    mockWorld.shutdown = run;
    return { signal: controller.signal, onSignal: () => void run(), run };
  },
}));
jest.mock('@/lib/messaging-channels/core/sweep', () => ({
  sweepChannelEvents: async (
    deps: { publish: (event: unknown) => Promise<unknown> },
    call: SweepCall,
  ) => {
    mockWorld.sweeps.push(call);
    await deps.publish({
      key: { channel: call.channel, realm: 'realm', eventKey: 'pending' },
      eventType: 'mention',
    });
    return { republished: 1, hasMore: mockWorld.sweep(call) };
  },
}));
jest.mock('@/lib/messaging-channels/stores/prisma-channel-stores', () => ({
  PRISMA_CHANNEL_EVENT_STORE: {},
}));
jest.mock('@/lib/telegram/runtime', () => ({
  createTelegramWorkers: () => mockWorkers(),
}));
jest.mock('@/lib/messaging-channels/webhook/hosting', () => ({
  createWebhookWorkers: () => mockWorkers(),
  runWebhookTick: mockNothing,
}));
jest.mock('@/lib/messaging-channels/runtime/jobs', () => ({
  parseChannelDispatchJob: () => null,
  parseChannelReplyJob: () => null,
  publishChannelDispatchJob: async () => {
    mockWorld.published.shared += 1;
  },
  isChannelDispatchPublishingEnabled: () => true,
  parseWorkflowWebhookWakeJob: (
    data: string,
    attributes: Readonly<Record<string, string>>,
  ): unknown =>
    attributes.jobKind === 'workflow_webhook_wake' ? JSON.parse(data) : null,
}));
jest.mock('@/lib/workflow-webhooks/hosting', () => ({
  createWorkflowWebhookHost: () => ({
    tick: mockNothing,
    deliver: mockNothing,
    wake: async (bindingId: string) => {
      mockWorld.wakes.push(bindingId);
    },
  }),
}));
jest.mock('@/lib/discord/job-publisher', () => ({
  parseDiscordDispatchJob: (data: string): unknown => JSON.parse(data),
  parseDiscordReplyJob: () => null,
  publishDiscordDispatchJob: async () => {
    mockWorld.published.discord += 1;
  },
  isDiscordPublishingEnabled: () => true,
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
  createDiscordWorkers: () => mockDiscordWorkers,
}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  createSlackWorkerSessionPool: () => ({
    closeAll: () => undefined,
    drain: mockNothing,
  }),
}));
jest.mock('@/lib/discord/gateway/gateway-client', () => ({
  DiscordGatewayClient: class {
    start = () => new Promise<void>(() => undefined);
    stop = mockNothing;
  },
}));
jest.mock('@/lib/discord/gateway/ingest', () => ({
  createDiscordGatewayHandler: () => () => undefined,
}));
jest.mock('@/lib/discord/gateway/session-store', () => ({
  createPrismaDiscordGatewaySessionStore: () => ({}),
}));
jest.mock('@/lib/discord/guild-installs', () => ({
  PRISMA_DISCORD_GUILD_INSTALL_STORE: {},
}));
jest.mock('@/lib/messaging-channels/adapters/discord/gateway-events', () => ({
  DISCORD_GATEWAY_INTENTS: 0,
}));
jest.mock('@/lib/messaging-channels/adapters/discord/rest', () => ({
  discordRest: async () => ({ ok: false }),
}));
jest.mock('@/lib/prisma', () => ({ prisma: { $disconnect: mockNothing } }));
jest.mock('@/lib/feature-flags/server', () => ({
  closeLaunchDarklyServerClient: mockNothing,
}));

import {
  CHANNEL_SWEEP_BUDGET_MS,
  createChannelSweep,
  loadChannelConsumers,
  type ChannelSweep,
} from '../channel-consumers';
import { runDiscordWorker } from '../discord-worker';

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

beforeEach(() => {
  jest.useFakeTimers();
  mockDiscordWorkers.handleDispatch.mockClear();
  Object.assign(mockWorld, {
    opened: new Map(),
    sweeps: [],
    sweep: () => false,
    published: { shared: 0, discord: 0 },
    wakes: [],
  });
});
afterEach(() => {
  jest.useRealTimers();
});

const sweptChannels = (): string[] =>
  mockWorld.sweeps.map(({ channel }) => channel);
const sweepOnce = async (sweep: ChannelSweep): Promise<void> => {
  sweep.start();
  await jest.advanceTimersByTimeAsync(0);
  await sweep.inFlight();
  sweep.stop();
};
async function slackHost() {
  const consumers = await loadChannelConsumers(
    ENV,
    mockLogger,
    jest
      .fn()
      .mockResolvedValue({ closeAll: () => undefined, drain: mockNothing }),
  );
  if (consumers === undefined) throw new Error('No channel consumers.');
  return consumers;
}

describe("the Slack worker's channel host", () => {
  it('serves Telegram, webhooks and workflow wake-ups, never Discord', async () => {
    const { registry, sweep, dispatchJobs, ...host } = await slackHost();
    expect([...registry.keys()]).toEqual(['telegram', 'webhook']);
    expect(host).toMatchObject({
      dispatchSubscription: 'shared-dispatch',
      replySubscription: 'shared-reply',
    });
    await sweepOnce(sweep);
    expect(sweptChannels()).toEqual(['telegram', 'webhook']);
    expect(mockWorld.published).toEqual({ shared: 2, discord: 0 });

    expect(dispatchJobs?.parse('{}', {})).toBeNull();
    const wake = dispatchJobs?.parse('{"bindingId":"b1"}', {
      jobKind: 'workflow_webhook_wake',
    });
    if (wake) await dispatchJobs?.handle(wake, new AbortController().signal);
    expect(mockWorld.wakes).toEqual(['b1']);
  });

  it.each([
    [
      'uses up its time',
      () => {
        jest.setSystemTime(Date.now() + 45_000);
        return false;
      },
    ],
    [
      'fails',
      () => {
        throw new Error('database unreachable');
      },
    ],
  ])(
    'sweeps a channel for its full share even when the one before it %s',
    async (_case, telegram) => {
      mockWorld.sweep = ({ channel }) => channel === 'telegram' && telegram();
      await sweepOnce((await slackHost()).sweep);
      expect(sweptChannels()).toEqual(['telegram', 'webhook']);
      expect(mockWorld.sweeps[1]?.budgetMs).toBeGreaterThanOrEqual(
        CHANNEL_SWEEP_BUDGET_MS / 2 - 1_000,
      );
    },
  );

  it('gives each of many channels long enough to claim an event', async () => {
    const channel = {
      id: 'telegram' as const,
      workers: mockWorkers(),
      republish: jest.fn().mockResolvedValue({ status: 'published' }),
      isPublishingEnabled: () => true,
    };
    await sweepOnce(createChannelSweep(mockLogger, Array(6).fill(channel)));
    expect(mockWorld.sweeps).toHaveLength(6);
    for (const { budgetMs } of mockWorld.sweeps)
      expect(budgetMs).toBeGreaterThan(10_000);
  });
});

it("the Discord worker serves only Discord's subscriptions, jobs and rows, sweeping until none are left", async () => {
  mockWorld.sweep = () => mockWorld.sweeps.length < 3;
  const running = runDiscordWorker({
    env: { ...ENV, NODE_ENV: 'test' },
    prepareEnv: () => undefined,
    heartbeatFile: path.join(tmpdir(), `channel-hosting-${process.pid}`),
    logger: mockLogger,
  });
  await jest.advanceTimersByTimeAsync(1_000);
  expect([...mockWorld.opened.keys()].sort()).toEqual([
    'discord-dispatch',
    'discord-reply',
  ]);
  expect(sweptChannels()).toEqual(['discord', 'discord', 'discord']);
  expect(mockWorld.published).toEqual({ shared: 0, discord: 3 });

  const job = { channel: 'discord', realm: 'guild-1', eventKey: 'event-1' };
  mockWorld.opened.get('discord-dispatch')?.({
    id: 'm-1',
    data: Buffer.from(JSON.stringify(job)),
    attributes: { eventType: 'mention' },
    deliveryAttempt: 1,
    ackWithResponse: mockNothing,
    nack: () => undefined,
  });
  await jest.advanceTimersByTimeAsync(0);
  expect(mockDiscordWorkers.handleDispatch.mock.calls).toEqual([
    [job, expect.anything()],
  ]);

  const stopping = mockWorld.shutdown();
  await jest.advanceTimersByTimeAsync(120_000);
  await stopping;
  await running;
});
