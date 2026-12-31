import type { DesktopSettingsDeepLinkSection } from '@canopy/protocol/share-deep-link';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import type { SettingsRoute } from '@canopy/protocol/settings';
import type { SettingsSection } from '@/components/settings/SettingsNav';
import {
  hostedSettingsOpenable,
  openHostedSettingsPath,
  useHostedSettingsAvailable,
} from '@/components/settings/hosted/hosted-settings-availability';
import { resolveHostedSettingsHref } from '@/components/settings/hosted/hosted-settings-location';
import {
  openAuthenticatedCloudPage,
  openAuthenticatedCloudPageReported,
} from '@/lib/openAuthenticatedCloudPage';
import { useNavigationStore } from '@/stores/navigationStore';

export interface SettingsDestinationOptions {
  readonly scrollTo?: string;
}

type HostedAccountPage = 'account' | 'git' | 'notifications' | 'profile';

function openSettingsDestination(
  hostedPage: HostedAccountPage,
  localSection: SettingsSection,
  options: SettingsDestinationOptions,
): void {
  const navigation = useNavigationStore.getState();
  const { scrollTo } = options;
  if (hostedSettingsOpenable()) {
    const route: SettingsRoute = { scope: 'account', page: hostedPage };
    if (scrollTo === undefined) {
      navigation.openAccountOrganizationSettings(route);
    } else {
      navigation.openAccountOrganizationSettings(route, { scrollTo });
    }
    return;
  }
  if (scrollTo === undefined) {
    navigation.openSettings(localSection);
  } else {
    navigation.openSettings(localSection, { scrollTo });
  }
}

export function openCloudAccountSettings(
  options: SettingsDestinationOptions = {},
): void {
  openSettingsDestination('account', 'account', options);
}

export function openGitHubSettings(
  options: SettingsDestinationOptions = {},
): void {
  openSettingsDestination('git', 'git', options);
}

export function openJiraSettings(
  options: SettingsDestinationOptions = {},
): void {
  const { scrollTo } = options;
  useNavigationStore
    .getState()
    .openSettings('jira', ...(scrollTo === undefined ? [] : [{ scrollTo }]));
}

export function openLinearSettings(
  options: SettingsDestinationOptions = {},
): void {
  const navigation = useNavigationStore.getState();
  if (options.scrollTo === undefined) navigation.openSettings('linear');
  else navigation.openSettings('linear', { scrollTo: options.scrollTo });
}

export function useCloudAccountSettingsLocation(): string {
  return useHostedSettingsAvailable()
    ? 'Settings → Account'
    : 'Settings → Providers';
}

export const LINEAR_SETTINGS_LOCATION = 'Settings → Linear';

export type SettingsOpenResult = 'settings' | 'web';

function openedInApp(open: () => boolean): boolean {
  try {
    return open();
  } catch {
    return false;
  }
}

export function openSettingsPathInApp(path: string): boolean {
  return openedInApp(
    () => hostedSettingsOpenable() && openHostedSettingsPath(path),
  );
}

export function settingsPathOpensInApp(path: string): boolean {
  return openedInApp(
    () =>
      hostedSettingsOpenable() &&
      resolveHostedSettingsHref(path, '', '/').kind === 'settings',
  );
}

export function openSettingsPathOrWeb(path: string): SettingsOpenResult {
  if (openSettingsPathInApp(path)) return 'settings';
  openAuthenticatedCloudPage(path);
  return 'web';
}

export function openAccountOrganizationPage(
  route: SettingsRoute,
): SettingsOpenResult {
  if (
    openedInApp(() => {
      if (!hostedSettingsOpenable()) return false;
      useNavigationStore.getState().openAccountOrganizationSettings(route);
      return true;
    })
  ) {
    return 'settings';
  }
  openAuthenticatedCloudPage(settingsRouteToPath(route));
  return 'web';
}

export function openSettingsDeepLink(
  section: DesktopSettingsDeepLinkSection,
): void {
  if (section !== 'organizations') {
    useNavigationStore.getState().openSettings(section);
    return;
  }
  openAccountOrganizationPage({ scope: 'organizations' });
}

export async function openSettingsPathOrWebReported(
  path: string,
): Promise<SettingsOpenResult | 'failed'> {
  if (openSettingsPathInApp(path)) return 'settings';
  return (await openAuthenticatedCloudPageReported(path)) ? 'web' : 'failed';
}
