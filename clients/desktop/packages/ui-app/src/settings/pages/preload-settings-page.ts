import {
  settingsPageDataKindForRoute,
  type OrganizationSettingsNavTab,
  type SettingsPageDataKind,
} from '@canopy/protocol/settings';
import { HOSTED_SETTINGS_PAGES } from './registry';

export function preloadSettingsPage(kind: SettingsPageDataKind): void {
  const page = HOSTED_SETTINGS_PAGES[kind];
  if (page.isLoaded()) return;
  page.preload().catch(() => {});
}

export function settingsPageLoaded(kind: SettingsPageDataKind): boolean {
  return HOSTED_SETTINGS_PAGES[kind].isLoaded();
}

export function preloadOrganizationTabPages(
  organizationId: string,
  tabs: readonly OrganizationSettingsNavTab[],
): void {
  for (const page of tabs)
    preloadSettingsPage(
      settingsPageDataKindForRoute({
        scope: 'organization',
        organizationId,
        page,
      }),
    );
}
