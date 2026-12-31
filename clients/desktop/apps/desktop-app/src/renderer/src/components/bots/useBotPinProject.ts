import { useCallback, useRef } from 'react';
import type { BotsClient } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';

export function useBotPinProject(
  bots: BotsClient | undefined,
  bot: BotRecord | null,
): ((projectId: string) => Promise<boolean>) | null {
  const attempt = useRef<{ target: string; key: string } | null>(null);
  const editBot = bots?.editBot;
  const pin = useCallback(
    async (projectId: string): Promise<boolean> => {
      if (editBot === undefined || bot === null) return false;
      const target = `${bot.botId}\n${bot.revision}\n${projectId}`;
      if (attempt.current?.target !== target)
        attempt.current = { target, key: globalThis.crypto.randomUUID() };
      const pins = bot.pins.map((saved) => saved.projectId);
      const result = await editBot({
        botId: bot.botId,
        expectedRevision: bot.revision,
        idempotencyKey: attempt.current.key,
        pins: pins.includes(projectId) ? pins : [...pins, projectId],
      });
      return result.ok;
    },
    [bot, editBot],
  );
  return editBot === undefined || bot === null ? null : pin;
}
