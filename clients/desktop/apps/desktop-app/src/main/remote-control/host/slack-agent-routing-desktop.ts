import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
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
import type {
  HostedSlackAgent,
  HostedSlackRoutingMessage,
} from './hosted-chat-dispatch';
import {
  markSlackChatUnrouted,
  readChannelThreadAgent,
  readSlackThreadAgent,
  recordChannelThreadAgent,
  recordSlackThreadAgent,
} from './hosted-orchestrator-desktop';

/**
 * The owner's custom Bots that can answer a Slack message: active, not
 * deleted, with Bots on. Read from the registry's own snapshot, so routing
 * never waits on a pinned project's disk check.
 */
export async function readRoutingBots(): Promise<readonly SlackRoutingBot[]> {
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  if (!isBotsExperimentEnabled()) return [];
  const { botArchiveLifecycle, getBotRegistryStore } =
    await import('../../bots/store-runtime');
  const store = getBotRegistryStore();
  await store.loadForRead();
  // Read the gate again after the load, so Bots turning off meanwhile routes
  // nothing.
  if (!isBotsExperimentEnabled()) return [];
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

/**
 * The owner's custom Bots that can answer a Telegram message (CAN-10498):
 * Slack's candidates, while Bot triggers are on, whose own Answer Telegram
 * messages switch is on. A Bot whose settings can't be read is not one.
 */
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
  // Read both gates again after the reads, so either turning off meanwhile
  // routes nothing.
  const { isBotsExperimentEnabled } = await import('../../bots/gate');
  if (!isBotTriggersEnabled() || !isBotsExperimentEnabled()) return [];
  return bots.filter((_bot, index) => answering[index] === true);
}

/**
 * The Orchestrator's stored name (CAN-10062), with Bots on; null with Bots
 * off, so only "Orchestrator" names it then.
 */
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
  // A Bot whose home can't take a turn now (its folder became a link, say)
  // leaves the message with the Orchestrator rather than refusing it.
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

/**
 * Telegram's routing (CAN-10498): its own candidates and its own record of
 * each tab's agent. A tab is never unrouted (the Orchestrator's record of it
 * reads as the Orchestrator's), and the helper model is never asked.
 */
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

/** Routes one chat's messages one at a time, so a resend picks the same agent. */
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

/**
 * Which agent answers a Slack message on this computer (CAN-9804): one of
 * the owner's custom Bots, or null for the Orchestrator.
 */
export function routeSlackMessageOnDesktop(
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps = DESKTOP_ROUTING_DEPS,
): Promise<HostedSlackAgent | null> {
  return serializedForChat(message.chatId, () =>
    routeMessage('Slack', message, deps, SLACK_ROUTING_POLICY),
  );
}

/**
 * Which agent answers a Telegram message on this computer (CAN-10498): a
 * custom Bot it addresses, or the tab's agent, or null for the Orchestrator.
 */
export function routeTelegramMessageOnDesktop(
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps = TELEGRAM_ROUTING_DEPS,
): Promise<HostedSlackAgent | null> {
  return serializedForChat(`telegram\u0000${message.chatId}`, () =>
    routeMessage('Telegram', message, deps, TELEGRAM_ROUTING_POLICY),
  );
}

/** One message through a channel's policy, logging the reason only. */
async function routeMessage(
  channel: 'Slack' | 'Telegram',
  message: HostedSlackRoutingMessage,
  deps: SlackAgentRoutingDeps,
  policy: ChannelRoutingPolicy,
): Promise<HostedSlackAgent | null> {
  // A record this computer can't read or write (a newer desktop's, say)
  // leaves the message with the Orchestrator, never unanswered.
  const choice = await chooseChannelAgent(message, deps, policy).catch(
    (error: unknown) => {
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
  // A thread's Bot whose home can't take a turn now answers through the
  // Orchestrator for this message; the thread keeps its agent.
  if (choice.checked !== true && !(await deps.available(choice.botId)))
    return null;
  return {
    botId: choice.botId,
    projectId: projectIdForBotId(choice.botId),
  };
}
