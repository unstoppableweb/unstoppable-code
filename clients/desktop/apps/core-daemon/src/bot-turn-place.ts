import {
  runsBotAgentInWorker,
  WORKER_RUNS_BOT_TURNS,
  type BotAgent,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { CoreChatTurnLaunchIntentSchema } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

function botAgentOf(intent: unknown, chat?: BotAgent): BotAgent {
  const read = CoreChatTurnLaunchIntentSchema.safeParse(intent).data;
  const named = read?.harness;
  const agent: BotAgent | undefined =
    (named?.executionHarness ?? named?.providerType)
      ? named
      : read?.defaultRoute
        ? { providerType: read.defaultRoute.provider }
        : chat;
  return {
    providerType: agent?.providerType,
    executionHarness: agent?.executionHarness,
    model: read?.model.selectedModelId ?? chat?.model,
  };
}

export function isCopilotBot(intent: unknown, chat?: BotAgent): boolean {
  const { providerType, executionHarness } = botAgentOf(intent, chat);
  return (executionHarness ?? providerType) === 'copilot';
}

export function daemonRunsBotMessage(
  projectId: string,
  intent: unknown,
  chat?: BotAgent,
  runsBotTurns = WORKER_RUNS_BOT_TURNS,
): boolean {
  return (
    runsBotTurns &&
    isBotProjectId(projectId) &&
    runsBotAgentInWorker(botAgentOf(intent, chat))
  );
}
