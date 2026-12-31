import type { AccountSettingsPage } from '@canopy/protocol/settings';
import type { SettingsNavIcon } from '@canopy/ui-app/settings/navigation';
import type { AccountNavKey } from '@canopy/ui-app/settings/navigation/account-nav-items';

export type RailHostedPage = AccountNavKey & AccountSettingsPage;

export type RailHostedIcon = SettingsNavIcon;
