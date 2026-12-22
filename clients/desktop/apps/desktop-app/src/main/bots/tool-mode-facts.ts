import type { BotToolFacts } from '@canopy/protocol/canopy-core';
import { projectIdForBotId } from '@canopy/protocol/chat-targets';
import { DEFAULT_BOT_MODE_GATE_DEPS as deps } from '../app-advisor/bot-mode-gate';

// Main holds the live tab, selected organization, account and flag sources.
// No tool name, arguments, action class or proposed decision crosses this port.
export async function readBotToolFacts(
  chat: BotToolFacts['chat'],
): Promise<BotToolFacts> {
  const botId = await deps.resolveActingBot(chat.projectId);
  if (projectIdForBotId(botId) !== chat.projectId)
    throw new Error('Bot identity changed.');
  const accountId = await deps.readAccountId();
  const context = await deps.readContext(botId);
  const origins = await deps.readTurnOrigins(chat);
  const bots =
    origins.kind === 'set'
      ? await Promise.all(
          origins.origins
            .filter((id) => id !== botId)
            .map(async (id) => {
              if ((await deps.resolveActingBot(projectIdForBotId(id))) !== id)
                throw new Error('Bot origin changed.');
              return {
                botId: id,
                mode: (await deps.readMode(id, context)).mode,
              };
            }),
        )
      : [];
  const { mode } = await deps.readMode(botId, context);
  if ((await deps.readAccountId()) !== accountId)
    throw new Error('Bot account changed.');
  return {
    chat,
    context,
    accountId,
    mode,
    enabled: deps.isEnabled(),
    shell: deps.isShellEnabled(),
    origins: origins.kind === 'floor' ? origins : { kind: 'set', bots },
  };
}
