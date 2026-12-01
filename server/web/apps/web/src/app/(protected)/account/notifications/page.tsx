import type { JSX } from 'react';
import { NotificationsPage } from '@canopy/ui-app/settings/account/NotificationsPage';

/**
 * Notifications tab: how Canopy reaches out to the viewer. Hosts the work
 * digest cadence toggles and the push notification opt-in.
 *
 * The session/PENDING gate and the page header live in the account layout, so
 * this page is only the content under it. Both cards load their own state client
 * side, and the shared page reads the unsubscribe acknowledgement
 * (`?digestUnsubscribed=1`) from the URL itself.
 */
export default function AccountNotificationsPage(): JSX.Element {
  // `account.notifications` page data is empty; the page takes no props.
  return <NotificationsPage />;
}
