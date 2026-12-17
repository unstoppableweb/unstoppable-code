/**
 * The Triggers tab each Bot last showed, remembered on this device so its
 * settings open where the person left them (CAN-10216). Best effort: storage
 * access is wrapped (private mode and sandboxed frames throw), and anything
 * unreadable reads as Slack, the first tab (CAN-10305).
 */
import {
  BOT_TRIGGER_SOURCES,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';

/**
 * A Triggers tab: Slack, shown only in this tab (CAN-10305), then each saved
 * trigger source. Slack is never a saved source.
 */
export type TriggersSubTab = 'slack' | BotTriggerSource;

export const TRIGGERS_SUB_TABS: readonly TriggersSubTab[] = [
  'slack',
  ...BOT_TRIGGER_SOURCES,
];

const STORAGE_PREFIX = 'canopy.botTriggers.lastTab.';

export function readLastTriggersTab(botId: string): TriggersSubTab {
  try {
    const stored = window.localStorage.getItem(`${STORAGE_PREFIX}${botId}`);
    return TRIGGERS_SUB_TABS.find((tab) => tab === stored) ?? 'slack';
  } catch {
    return 'slack';
  }
}

export function rememberTriggersTab(botId: string, tab: TriggersSubTab): void {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${botId}`, tab);
  } catch {
    // Not remembered; the next open shows Slack.
  }
}
