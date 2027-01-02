import type { BotRecord } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';

export async function writeBotPrimary(
  botId: BotId,
  expectedPrimaryRevision: number,
  primaryChatId: string,
  assertCurrent: () => true,
): Promise<BotRecord> {
  const { setBotPrimaryInDaemon } = await import('../lib/daemon-bots-route');
  return setBotPrimaryInDaemon(
    { botId, expectedPrimaryRevision, primaryChatId },
    assertCurrent,
  );
}
