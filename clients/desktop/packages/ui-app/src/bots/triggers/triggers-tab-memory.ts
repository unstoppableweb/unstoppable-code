/**
 * The Triggers tab each Bot last showed, remembered on this device so its
 * settings open where the person left them (CAN-10216). Best effort: storage
 * access is wrapped (private mode and sandboxed frames throw), and anything
 * unreadable reads as Slack, the first tab (CAN-10305).
 */
import type { BotTriggerSource } from '@canopy/protocol/bots/bot-triggers';

/**
 * A Triggers tab: Slack and Telegram, shown only in this tab (CAN-10305,
 * CAN-10499), then each saved trigger source with a tab. Neither messaging
 * app is a saved source. Gmail is saved but gets its tab with its Turn on
 * (CAN-10507), so it is listed here only then.
 */
export type TriggersSubTab =
  | 'slack'
  | 'telegram'
  | Exclude<BotTriggerSource, 'gmail'>;

/** A saved source that has a Triggers tab. */
export type TriggersTabSource = Exclude<TriggersSubTab, 'slack' | 'telegram'>;

export const TRIGGERS_SUB_TABS: readonly TriggersSubTab[] = [
  'slack',
  'telegram',
  'linear',
  'github',
  'webhook',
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
