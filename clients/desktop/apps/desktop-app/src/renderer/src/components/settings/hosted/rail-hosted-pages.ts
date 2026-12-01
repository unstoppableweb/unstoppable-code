import type { AccountSettingsPage } from '@canopy/protocol/settings';
import type { SettingsNavIcon } from '@canopy/ui-app/settings/navigation';
import type { AccountNavKey } from '@canopy/ui-app/settings/navigation/account-nav-items';

/**
 * An account page the settings rail places among its local tabs: a page the
 * hosted account rail offers and the account route can open.
 */
export type RailHostedPage = AccountNavKey & AccountSettingsPage;

/** The icon of a hosted page's rail row. */
export type RailHostedIcon = SettingsNavIcon;
