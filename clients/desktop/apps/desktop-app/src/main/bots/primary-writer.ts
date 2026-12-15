import type { BotRecord } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';

/**
 * Names a Bot's Primary chat (CAN-9910). `core-daemon` is the Bot registry's
 * one writer, so Electron main sends the write there and never writes
 * `bots.json` itself. Refused unless the stored `primaryRevision` equals
 * `expectedPrimaryRevision`; `assertCurrent` is the caller's Bot effect
 * admission, checked just before the write is sent.
 */
export async function writeBotPrimary(
  botId: BotId,
  expectedPrimaryRevision: number,
  primaryChatId: string,
  assertCurrent: () => true,
): Promise<BotRecord> {
  // The daemon route imports Bot discovery; defer it to keep this edge light.
  const { setBotPrimaryInDaemon } = await import('../lib/daemon-bots-route');
  return setBotPrimaryInDaemon(
    { botId, expectedPrimaryRevision, primaryChatId },
    assertCurrent,
  );
}
