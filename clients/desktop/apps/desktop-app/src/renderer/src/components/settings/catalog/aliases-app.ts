import type { SettingsSectionAliases } from './types';

/**
 * Sections whose rows now live on the appearance, shortcuts, privacy,
 * remote tabs: a request for one opens that tab, scrolled to the
 * row that replaced it.
 *
 * `legal` is not aliased: it is the About page.
 */
export const APP_SECTION_ALIASES: SettingsSectionAliases = {
  // The General tab is gone (2026-11-25). Its rows moved to Advanced,
  // Shortcuts, Permissions and About; a bare request for it, which is also
  // what an unknown section falls back to, opens Appearance, the first tab
  // of the app's own group.
  canopy: { tab: 'display' },
  // Dictation: one switch on Shortcuts. Where dictation does not run
  // (Windows), `resolveSettingsSection` sends the request to the fallback.
  dictation: { tab: 'shortcuts', scrollTo: 'settings-dictation' },
};
