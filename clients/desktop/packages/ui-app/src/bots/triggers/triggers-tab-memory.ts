import type { BotTriggerSource } from '@canopy/protocol/bots/bot-triggers';

export type TriggersSubTab = 'slack' | 'telegram' | BotTriggerSource;

export type TriggersTabSource = Exclude<TriggersSubTab, 'slack' | 'telegram'>;

export const TRIGGERS_SUB_TABS: readonly TriggersSubTab[] = [
  'slack',
  'telegram',
  'linear',
  'github',
  'webhook',
  'gmail',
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
  } catch {}
}
