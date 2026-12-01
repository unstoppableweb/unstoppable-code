import type { SettingsSectionAliases } from './types';

/**
 * Sections whose rows now live on the advanced, labs tabs: a request for one opens
 * that tab, scrolled to the row that replaced it.
 */
export const ADVANCED_SECTION_ALIASES: SettingsSectionAliases = {
  // Code Graph's own page is gone: whether it runs is the Code Graph row on
  // Files (what every deep link to `code-graph` comes to change), its queue
  // is on Advanced › Diagnostics, and the generation timeout keeps its
  // default.
  'code-graph': { tab: 'files', scrollTo: 'settings-files-code-graph' },
};
