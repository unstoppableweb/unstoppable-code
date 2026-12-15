/**
 * The Triggers tab each Bot last showed, remembered on this device so its
 * settings open where the person left them (CAN-10216). Best effort: storage
 * access is wrapped (private mode and sandboxed frames throw), and anything
 * unreadable reads as Linear, the default.
 */
import {
  BOT_TRIGGER_SOURCES,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';

const STORAGE_PREFIX = 'canopy.botTriggers.lastTab.';

export function readLastTriggersTab(botId: string): BotTriggerSource {
  try {
    const stored = window.localStorage.getItem(`${STORAGE_PREFIX}${botId}`);
    return BOT_TRIGGER_SOURCES.find((source) => source === stored) ?? 'linear';
  } catch {
    return 'linear';
  }
}

export function rememberTriggersTab(
  botId: string,
  source: BotTriggerSource,
): void {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${botId}`, source);
  } catch {
    // Not remembered; the next open shows Linear.
  }
}
