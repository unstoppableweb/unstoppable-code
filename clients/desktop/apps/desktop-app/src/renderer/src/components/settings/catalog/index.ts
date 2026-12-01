import type { SettingsSection } from '@canopy/desktop-shared/types';
import { ACCOUNT_SECTION_ALIASES } from './aliases-account';
import { ADVANCED_SECTION_ALIASES } from './aliases-advanced';
import { AGENTS_SECTION_ALIASES } from './aliases-agents';
import { APP_SECTION_ALIASES } from './aliases-app';
import { NOTIFICATIONS_SECTION_ALIASES } from './aliases-notifications';
import { TOOLS_SECTION_ALIASES } from './aliases-tools';
import { ACCOUNT_SEARCH_ENTRIES } from './search-account';
import { ADVANCED_SEARCH_ENTRIES } from './search-advanced';
import { AGENTS_SEARCH_ENTRIES } from './search-agents';
import { APP_SEARCH_ENTRIES } from './search-app';
import { NOTIFICATIONS_SEARCH_ENTRIES } from './search-notifications';
import { TOOLS_SEARCH_ENTRIES } from './search-tools';
import type {
  DesktopSettingsSearchEntry,
  SettingsSectionAlias,
  SettingsSectionAliases,
} from './types';

export type {
  DesktopSettingsSearchEntry,
  SettingsSectionAlias,
  SettingsSectionAliases,
} from './types';

/**
 * Every setting the rail's search finds, in rail order. Each tab group keeps
 * its own list beside its aliases, so the groups change independently.
 */
export const SETTINGS_SEARCH_ENTRIES: readonly DesktopSettingsSearchEntry[] = [
  ...ACCOUNT_SEARCH_ENTRIES,
  ...APP_SEARCH_ENTRIES.filter((entry) => entry.tabId === 'appearance'),
  ...NOTIFICATIONS_SEARCH_ENTRIES,
  ...APP_SEARCH_ENTRIES.filter((entry) => entry.tabId !== 'appearance'),
  ...AGENTS_SEARCH_ENTRIES,
  ...TOOLS_SEARCH_ENTRIES,
  ...ADVANCED_SEARCH_ENTRIES,
];

const SECTION_ALIASES: SettingsSectionAliases = {
  ...ACCOUNT_SECTION_ALIASES,
  ...APP_SECTION_ALIASES,
  ...NOTIFICATIONS_SECTION_ALIASES,
  ...AGENTS_SECTION_ALIASES,
  ...TOOLS_SECTION_ALIASES,
  ...ADVANCED_SECTION_ALIASES,
};

/**
 * Where a section that left the rail now lives, or `undefined` for a
 * section that is still its own tab or page. Requests for an aliased
 * section (deep links, App Advisor, the palette, campaigns) open its tab.
 */
export function settingsSectionAlias(
  section: SettingsSection,
): SettingsSectionAlias | undefined {
  return SECTION_ALIASES[section];
}
