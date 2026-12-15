import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  chooseSlackAgent,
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
  readSlackThreadAgent,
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

const routeQueues = new Map<string, Promise<unknown>>();

/** Routes one chat's messages one at a time, so a resend picks the same agent. */
function serializedForChat<T>(
  chatId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = routeQueues.get(chatId) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.catch(() => undefined);
  routeQueues.set(chatId, settled);
  void settled.then(() => {
    if (routeQueues.get(chatId) === settled) routeQueues.delete(chatId);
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
  return serializedForChat(message.chatId, async () => {
    // A record this computer can't read or write (a newer desktop's, say)
    // leaves the message with the Orchestrator, never unanswered.
    const choice = await chooseSlackAgent(message, deps).catch(
      (error: unknown) => {
        logMainProcessWarn('Slack message routing failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        return null;
      },
    );
    if (choice === null) return null;
    if (choice.reason !== 'no_bots')
      logMainProcessInfo('Slack message routed', { reason: choice.reason });
    if (choice.botId === APP_ADVISOR_BOT_ID) return null;
    // A thread's Bot whose home can't take a turn now answers through the
    // Orchestrator for this message; the thread keeps its agent.
    if (choice.checked !== true && !(await deps.available(choice.botId)))
      return null;
    return {
      botId: choice.botId,
      projectId: projectIdForBotId(choice.botId),
    };
  });
}
