import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  chooseChannelAgent,
  SLACK_ROUTING_POLICY,
  TELEGRAM_ROUTING_POLICY,
  type ChannelRoutingPolicy,
  type SlackAgentRoutingDeps,
  type SlackRoutingBot,
} from '../../bots/slack-agent-routing';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../../lib/main-process-logging';
import {
  NewerMessagingRecordError,
  type HostedSlackAgent,
  type HostedSlackRoutingMessage,
} from './hosted-chat-dispatch';
import {
  botHasDelivery,
  botHoldsSlackChat,
  findStrayDelivery,
  markSlackChatUnrouted,
  readChannelThreadAgent,
  readDelivery,
  readSlackThreadAgent,
  recordChannelThreadAgent,
  recordDelivery,
  recordSlackThreadAgent,
  type HostedOrchestratorChatReads,
} from './hosted-orchestrator-desktop';

export async function readRoutingBots(): Promise<readonly SlackRoutingBot[]> {
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  if (!isBotsExperimentEnabled()) return [];
  const { botArchiveLifecycle, getBotRegistryStore, readBotRegistryLoadState } =
    await import('../../bots/store-runtime');
  const store = getBotRegistryStore();
  const { status } = await readBotRegistryLoadState(store, APP_ADVISOR_BOT_ID, {
    readOnly: true,
  });
  if (!isBotsExperimentEnabled()) return [];
  if (status === 'unreadable' || status === 'unsupported')
    throw new Error(`Bot registry is ${status}.`);
  return store
    .snapshot()
    .filter(
      (record) =>
        record.botId !== APP_ADVISOR_BOT_ID &&
        record.deletedAt === null &&
        botArchiveLifecycle(record) === 'active',
    )
    .map((record) => ({
      botId: record.botId,
      name: record.name,
      description: record.description,
    }));
}

async function readTelegramRoutingBots(): Promise<readonly SlackRoutingBot[]> {
  const { isBotTriggersEnabled } =
    await import('../../bots/bot-triggers-rollout');
  if (!isBotTriggersEnabled()) return [];
  const bots = await readRoutingBots();
  if (bots.length === 0) return [];
  const { readBotSettingsForArchive } = await import('../../bots/bot-settings');
  const answering = await Promise.all(
    bots.map((bot) =>
      readBotSettingsForArchive(bot.botId, { strictRead: true }).then(
        (settings) => settings.answersTelegram,
        () => false,
      ),
    ),
  );
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  if (!isBotTriggersEnabled() || !isBotsExperimentEnabled()) return [];
  return bots.filter((_bot, index) => answering[index] === true);
}

async function readOrchestratorName(): Promise<string | null> {
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  if (!isBotsExperimentEnabled()) return null;
  const { getBotRegistryStore } = await import('../../bots/store-runtime');
  const store = getBotRegistryStore();
  await store.loadForRead();
  return (
    store.snapshot().find((record) => record.botId === APP_ADVISOR_BOT_ID)
      ?.name ?? null
  );
}

const DESKTOP_ROUTING_DEPS: SlackAgentRoutingDeps = {
  bots: readRoutingBots,
  orchestratorName: readOrchestratorName,
  threadAgent: readSlackThreadAgent,
  recordThreadAgent: recordSlackThreadAgent,
  markUnrouted: markSlackChatUnrouted,
  available: async (botId) => {
    try {
      const { assertBotTurnHomeAvailable } =
        await import('../../bots/bot-home');
      await assertBotTurnHomeAvailable(projectIdForBotId(botId));
      return true;
    } catch (error) {
      logMainProcessWarn('Slack Bot home unavailable', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    }
  },
  score: async (request, bots) => {
    const { scoreSlackBots } = await import('../../bots/slack-agent-triage');
    return scoreSlackBots(request, bots);
  },
};

const TELEGRAM_ROUTING_DEPS: SlackAgentRoutingDeps = {
  ...DESKTOP_ROUTING_DEPS,
  bots: readTelegramRoutingBots,
  threadAgent: (chatId) => readChannelThreadAgent('telegram', chatId),
  recordThreadAgent: (chatId, botId) =>
    recordChannelThreadAgent('telegram', chatId, botId),
  markUnrouted: () => Promise.resolve(),
  score: () => Promise.resolve(null),
};

const routeQueues = new Map<string, Promise<unknown>>();

function serializedForChat<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = routeQueues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.catch(() => undefined);
  routeQueues.set(key, settled);
  void settled.then(() => {
    if (routeQueues.get(key) === settled) routeQueues.delete(key);
  });
  return next;
}

export function routeSlackMessageOnDesktop(
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps = DESKTOP_ROUTING_DEPS,
  port?: HostedOrchestratorChatReads,
): Promise<HostedSlackAgent | null> {
  return serializedForChat(message.chatId, () =>
    routeSlackMessage(message, deps, port),
  );
}

async function readUndeletedBotIds(): Promise<readonly BotId[]> {
  const { getBotRegistryStore } = await import('../../bots/store-runtime');
  const store = getBotRegistryStore();
  await store.loadForRead();
  return store
    .snapshot()
    .filter(
      (record) =>
        record.botId !== APP_ADVISOR_BOT_ID && record.deletedAt === null,
    )
    .map((record) => record.botId);
}

async function findStray(
  channel: 'slack' | 'telegram',
  message: HostedSlackRoutingMessage,
  port: HostedOrchestratorChatReads | undefined,
  botsOn: boolean,
): Promise<HostedSlackAgent | null> {
  if (port === undefined) return null;
  const stray = await findStrayDelivery(
    channel,
    port,
    message,
    botsOn ? await readUndeletedBotIds() : [],
  );
  if (stray !== null)
    logMainProcessWarn('Channel message found outside its saved record', {
      channel,
    });
  return stray;
}

async function routeSlackMessage(
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
  port: HostedOrchestratorChatReads | undefined,
): Promise<HostedSlackAgent | null> {
  const { chatId, userMessageId } = message;
  const bots = await deps.bots();
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  const botsOn = isBotsExperimentEnabled();
  const stray = await findStray('slack', message, port, botsOn);
  if (stray !== null) return stray;
  const saved = await readDelivery('slack', chatId, userMessageId).catch(
    (error: unknown) => {
      if (!botsOn && error instanceof NewerMessagingRecordError) return null;
      throw error;
    },
  );
  if (saved !== null) {
    if (saved === APP_ADVISOR_BOT_ID) return null;
    if (
      !(await deps.available(saved)) &&
      !(await botHoldsSlackChat(saved, chatId))
    )
      throw new Error('The Bot saved for this Slack message is unavailable.');
    return { botId: saved, projectId: projectIdForBotId(saved) };
  }
  const agent = await routeMessage(
    'Slack',
    message,
    { ...deps, bots: () => Promise.resolve(bots) },
    SLACK_ROUTING_POLICY,
  );
  if (botsOn)
    await recordDelivery(
      'slack',
      chatId,
      userMessageId,
      agent?.botId ?? APP_ADVISOR_BOT_ID,
    );
  return agent;
}

export function routeTelegramMessageOnDesktop(
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps = TELEGRAM_ROUTING_DEPS,
  port?: HostedOrchestratorChatReads,
): Promise<HostedSlackAgent | null> {
  return serializedForChat(`telegram\u0000${message.chatId}`, () =>
    routeTelegramMessage(message, deps, port),
  );
}

async function routeTelegramMessage(
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
  port: HostedOrchestratorChatReads | undefined,
): Promise<HostedSlackAgent | null> {
  const { chatId, userMessageId } = message;
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  const stray = await findStray(
    'telegram',
    message,
    port,
    isBotsExperimentEnabled(),
  );
  if (stray !== null) return stray;
  const saved = await readDelivery('telegram', chatId, userMessageId);
  if (saved !== null) {
    if (saved === APP_ADVISOR_BOT_ID) return null;
    const answers = (await deps.bots()).some((bot) => bot.botId === saved);
    if (
      !(answers && (await deps.available(saved))) &&
      port !== undefined &&
      !(await botHasDelivery(port, 'telegram', saved, message))
    )
      throw new Error(
        'The Bot saved for this Telegram message is unavailable.',
      );
    return { botId: saved, projectId: projectIdForBotId(saved) };
  }
  const seen: { noBots: boolean; threadAgent: BotId | null } = {
    noBots: false,
    threadAgent: null,
  };
  const agent = await routeMessage(
    'Telegram',
    message,
    {
      ...deps,
      bots: async () => {
        const bots = await deps.bots();
        seen.noBots = bots.length === 0;
        return bots;
      },
      recordThreadAgent: (_chatId, botId) => {
        seen.threadAgent = botId;
        return Promise.resolve();
      },
    },
    TELEGRAM_ROUTING_POLICY,
  );
  const ranWhileNoBotAnswered =
    agent !== null &&
    port !== undefined &&
    (await botHasDelivery(port, 'telegram', APP_ADVISOR_BOT_ID, message));
  if (ranWhileNoBotAnswered) {
    await recordDelivery('telegram', chatId, userMessageId, APP_ADVISOR_BOT_ID);
    return null;
  }
  if (seen.threadAgent !== null)
    await deps.recordThreadAgent(chatId, seen.threadAgent);
  if (!seen.noBots)
    await recordDelivery(
      'telegram',
      chatId,
      userMessageId,
      agent?.botId ?? APP_ADVISOR_BOT_ID,
    );
  return agent;
}

async function routeMessage(
  channel: 'Slack' | 'Telegram',
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
  policy: ChannelRoutingPolicy,
): Promise<{ readonly botId: BotId; readonly projectId: string } | null> {
  const choice = await chooseChannelAgent(message, deps, policy).catch(
    (error: unknown) => {
      if (channel === 'Slack') throw error;
      logMainProcessWarn(`${channel} message routing failed`, {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return null;
    },
  );
  if (choice === null) return null;
  if (choice.reason !== 'no_bots')
    logMainProcessInfo(`${channel} message routed`, {
      reason: choice.reason,
    });
  if (choice.botId === APP_ADVISOR_BOT_ID) return null;
  if (choice.checked !== true && !(await deps.available(choice.botId))) {
    if (channel === 'Slack')
      await deps.markUnrouted(message.chatId, message.userMessageId, {
        pairOnly: true,
      });
    return null;
  }
  return {
    botId: choice.botId,
    projectId: projectIdForBotId(choice.botId),
  };
}
