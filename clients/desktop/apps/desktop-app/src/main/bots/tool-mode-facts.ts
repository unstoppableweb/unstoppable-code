import type {
  BotToolFacts,
  BotTurnOrigins,
} from '@canopy/protocol/canopy-core';
import { projectIdForBotId } from '@canopy/protocol/chat-targets';
import {
  botModeOrgLimitHoldsExceptions,
  DEFAULT_BOT_MODE_GATE_DEPS,
  readOriginMode,
  type BotModeGateDeps,
} from '../app-advisor/bot-mode-gate';

export async function readBotToolFacts(
  chat: BotToolFacts['chat'],
  turn?: BotTurnOrigins,
  deps: BotModeGateDeps = DEFAULT_BOT_MODE_GATE_DEPS,
): Promise<BotToolFacts> {
  const botId = await deps.resolveActingBot(chat.projectId);
  if (projectIdForBotId(botId) !== chat.projectId)
    throw new Error('Bot identity changed.');
  const accountId = await deps.readAccountId();
  const context = await deps.readContext(botId);
  const origins = turn ?? (await deps.readTurnOrigins(chat));
  const bots =
    origins.kind === 'set'
      ? await Promise.all(
          origins.origins
            .filter((id) => id !== botId)
            .map(async (id) => ({
              botId: id,
              mode: (await readOriginMode(id, [context], deps)).mode,
            })),
        )
      : [];
  const own = await deps.readMode(botId, context);
  if ((await deps.readAccountId()) !== accountId)
    throw new Error('Bot account changed.');
  return {
    chat,
    context,
    accountId,
    mode: own.mode,
    ...(turn && { orgLimited: botModeOrgLimitHoldsExceptions(own) }),
    enabled: deps.isEnabled(),
    shell: deps.isShellEnabled(),
    origins: origins.kind === 'floor' ? origins : { kind: 'set', bots },
  };
}
